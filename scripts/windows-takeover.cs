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
    internal static void Use(object strings) { var table = strings as Dictionary<string,object>; if (table != null) current = table; }
    internal static string Get(string key) { object value; return current.TryGetValue(key, out value) && value is string ? (string)value : key; }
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
      if (!testMode) {
        CursorSkin.RecoverLeftover();
        AppDomain.CurrentDomain.ProcessExit += delegate { CursorSkin.Restore(); };
        AppDomain.CurrentDomain.UnhandledException += delegate { CursorSkin.Restore(); };
      }
      try { using (var context = new Controller(eventName, testMode)) Application.Run(context); }
      finally { CursorSkin.Restore(); }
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
    internal static Rectangle[] ActiveDisplays() {
      var result=new List<Rectangle>();
      if(!EnumDisplayMonitors(IntPtr.Zero,IntPtr.Zero,delegate(IntPtr monitor,IntPtr dc,IntPtr rect,IntPtr data){
        var info=new MonitorInfo {size=(uint)Marshal.SizeOf(typeof(MonitorInfo))};
        if(GetMonitorInfo(monitor,ref info)&&info.bounds.right>info.bounds.left&&info.bounds.bottom>info.bounds.top)result.Add(info.bounds.Bounds);
        return true;
      },IntPtr.Zero))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(),"Could not enumerate active displays");
      result.Sort(delegate(Rectangle a,Rectangle b){int x=a.Left.CompareTo(b.Left);return x!=0?x:a.Top.CompareTo(b.Top);});
      return result.ToArray();
    }
    internal static Rectangle DisplayFromPoint(Point point) {
      var info=new MonitorInfo {size=(uint)Marshal.SizeOf(typeof(MonitorInfo))};
      if(!GetMonitorInfo(MonitorFromPoint(point,2),ref info))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(),"Could not locate pointer display");
      return info.bounds.Bounds;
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
    internal static void KeepOnTop(IntPtr window) { SetWindowPos(window,new IntPtr(-1),0,0,0,0,0x213); }
    [StructLayout(LayoutKind.Sequential)] internal struct Placement { public uint length, flags, showCmd; public Point minPosition, maxPosition; public Rect normal; }
    [DllImport("user32.dll")] internal static extern bool GetWindowPlacement(IntPtr window, ref Placement placement);
    [DllImport("user32.dll")] internal static extern bool SetWindowPlacement(IntPtr window, ref Placement placement);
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
    internal static Rectangle PrimaryWorkArea() {
      var info = new MonitorInfo { size = (uint)Marshal.SizeOf(typeof(MonitorInfo)) };
      return GetMonitorInfo(MonitorFromPoint(new Point(0,0), 1), ref info) ? info.work.Bounds : Screen.PrimaryScreen.WorkingArea;
    }
  }

  // Where the user's own mouse last moved, for the overlay's lock button. A
  // low-level hook records local and remote-desktop mouse movement. Only
  // injected movement bearing DSH's input marker is skipped; remote tools
  // also set LLMHF_INJECTED. SetCursorPos never reaches the hook.
  // The hook stores one number, so system input never waits on the overlay.
  internal sealed class PointerWatch : IDisposable {
    readonly Native.Hook callback;
    readonly ManualResetEvent ready = new ManualResetEvent(false);
    IntPtr hook; volatile uint threadId; long packed; volatile bool seen, testFed, disposed;
    internal PointerWatch() {
      callback = OnMouse;
      new Thread(Run) { IsBackground = true, Name = "DSH overlay pointer" }.Start();
      ready.WaitOne(2000);
    }
    internal bool Active { get { return hook != IntPtr.Zero; } }
    void Run() {
      Native.Msg message; Native.PeekMessage(out message, IntPtr.Zero, 0, 0, 0);
      threadId = Native.GetCurrentThreadId();
      if (disposed) { ready.Set(); return; }
      hook = Native.SetWindowsHookEx(14, callback, Native.GetModuleHandle(null), 0);
      ready.Set();
      if (hook == IntPtr.Zero) return;
      try { if (!disposed) while (Native.GetMessage(out message, IntPtr.Zero, 0, 0) > 0) { } }
      finally { Native.UnhookWindowsHookEx(hook); hook = IntPtr.Zero; }
    }
    IntPtr OnMouse(int code, IntPtr message, IntPtr data) {
      if (code >= 0 && !testFed) Record(message.ToInt32(), data);
      return Native.CallNextHookEx(hook, code, message, data);
    }
    // MSLLHOOKSTRUCT: pt.x at 0, pt.y at 4, flags at 12 (1 = injected, 2 = injected from a lower integrity level).
    void Record(int kind, IntPtr data) {
      if (kind != 0x200) return;
      int flags=Marshal.ReadInt32(data,12);
      ulong extra=IntPtr.Size==8?unchecked((ulong)Marshal.ReadInt64(data,24)):unchecked((uint)Marshal.ReadInt32(data,20));
      if((flags&0x03)==1&&extra==(ulong)KeyboardWatch.InputMarker){seen=false;return;}
      Interlocked.Exchange(ref packed, ((long)Marshal.ReadInt32(data, 0) << 32) | (uint)Marshal.ReadInt32(data, 4));
      seen = true;
    }
    // Tests feed the same parser a hook record built in memory, so no real input is needed.
    internal void TestFeed(int x, int y, int flags, ulong extra) {
      testFed = true; IntPtr data = Marshal.AllocHGlobal(32);
      try { for (int offset = 0; offset < 32; offset += 4) Marshal.WriteInt32(data, offset, 0); Marshal.WriteInt32(data, 0, x); Marshal.WriteInt32(data, 4, y); Marshal.WriteInt32(data, 12, flags); if(IntPtr.Size==8)Marshal.WriteInt64(data,24,unchecked((long)extra));else Marshal.WriteInt32(data,20,unchecked((int)extra)); Record(0x200, data); }
      finally { Marshal.FreeHGlobal(data); }
    }
    internal bool Latest(out Native.Point point) {
      long value = Interlocked.Read(ref packed); point = new Native.Point((int)(value >> 32), (int)value);
      return seen;
    }
    public void Dispose() { disposed = true; if (threadId != 0) Native.PostThreadMessage(threadId, 0x12, IntPtr.Zero, IntPtr.Zero); }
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
    internal static bool OwnInput(uint flags, UIntPtr extra){return (flags&0x10u)!=0&&(flags&0x02u)==0&&extra.ToUInt64()==(ulong)InputMarker;}
    readonly Native.Hook callback;
    readonly EventWaitHandle available;
    readonly ManualResetEvent started = new ManualResetEvent(false);
    readonly Func<int,bool,bool,bool> handle;
    IntPtr hook; uint threadId; volatile bool disposed;
    volatile int installs;
    internal int Installs {get{return installs;}}
    internal KeyboardWatch(string eventName, Func<int,bool,bool,bool> onKey) {
      handle=onKey;callback=OnKey;
      available=new EventWaitHandle(false,EventResetMode.ManualReset,eventName+"-ready");
      new Thread(Run){IsBackground=true,Name="DSH stop keyboard"}.Start();
      if(!started.WaitOne(3000)||!Active)throw new InvalidOperationException("Could not start the stop keyboard listener");
    }
    internal bool Active {get{return hook!=IntPtr.Zero&&!disposed;}}
    void ReplaceHook(){
      var next=Native.SetWindowsHookEx(13,callback,Native.GetModuleHandle(null),0);
      if(next==IntPtr.Zero){available.Reset();return;}
      var old=hook;hook=next;available.Set();installs++;
      if(old!=IntPtr.Zero)Native.UnhookWindowsHookEx(old);
    }
    void Run(){
      Native.Msg message;Native.PeekMessage(out message,IntPtr.Zero,0,0,0);threadId=Native.GetCurrentThreadId();
      try{
        ReplaceHook();started.Set();
        while(!disposed&&Native.GetMessage(out message,IntPtr.Zero,0,0)>0){if(message.message==0x8001)ReplaceHook();else if(message.message==0x8002)handle(0x1B,false,true);}
      }finally{available.Reset();if(hook!=IntPtr.Zero)Native.UnhookWindowsHookEx(hook);hook=IntPtr.Zero;}
    }
    IntPtr OnKey(int code,IntPtr message,IntPtr data){
      if(code>=0){int kind=message.ToInt32();if(kind==0x100||kind==0x104||kind==0x101||kind==0x105){
        var key=(Native.Key)Marshal.PtrToStructure(data,typeof(Native.Key));
        if(handle((int)key.vk,OwnInput(key.flags,key.extra),kind==0x100||kind==0x104))return new IntPtr(1);
      }}
      return Native.CallNextHookEx(hook,code,message,data);
    }
    internal void Reinstall(){if(threadId!=0&&!disposed)Native.PostThreadMessage(threadId,0x8001,IntPtr.Zero,IntPtr.Zero);}
    internal void TestStop(){Native.PostThreadMessage(threadId,0x8002,IntPtr.Zero,IntPtr.Zero);}
    public void Dispose(){disposed=true;available.Reset();if(threadId!=0)Native.PostThreadMessage(threadId,0x12,IntPtr.Zero,IntPtr.Zero);}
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
      mutex=new Mutex(false,name+"-lock");
      mapping=MemoryMappedFile.CreateOrOpen(name,8);
      view=mapping.CreateViewAccessor(0,8);
      if(!Read(false))throw new InvalidOperationException("Could not initialize shared stop listener");
      thread=new Thread(Run){IsBackground=true,Name="DSH shared stop"};thread.Start();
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
      closing.Set();thread.Join(2000);
      lock(gate){disposed=true;view.Dispose();mapping.Dispose();mutex.Dispose();}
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
    long keyCount, letterAt = -1, letterIndex = -1, commitIndex = -1;
    bool? testIme, testSystemDown;
    readonly bool testMode;
    readonly CommandJson json = new CommandJson();
    readonly List<Frame> frames = new List<Frame>();
    readonly List<PillWindow> pills = new List<PillWindow>();
    PointerFrame pointer;
    ProgressFrame progress;
    PointerWatch pointerWatch;
    Native.Point? testOverlayCursor;
    DateTime progressPreviewUntil=DateTime.MinValue;
    bool progressCloseWhenIdle;
    string lastTurnKey="",dismissedTurnKey;
    bool progressSettingEnabled=true;
    volatile bool progressAvailable;
    int progressKey,progressModifiers;
    Native.Point? testPointerPoint;
    Rectangle[] displays=new Rectangle[0],testDisplays;
    string displaySignature="";
    DateTime nextDisplayPoll=DateTime.MinValue;
    int displayRevision;
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    volatile bool armed, paused, shuttingDown;
    bool previewOnly;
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
    // Whether the banner names the stop keys after its text ("Esc 停止").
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
    DateTime glideAt = DateTime.MinValue, rippleAt = DateTime.MinValue;
    const double GlideMs = 260, RippleMs = 420;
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
      cancel = new EventWaitHandle(false, EventResetMode.ManualReset, eventName);
      var handle = dispatcher.Handle;
      cancel.Reset();
      string group=tests?(Environment.GetEnvironmentVariable("WCU_TEST_STOP_GROUP")??eventName+"-test-stop"):
        "Local\\DSH-WCU-AllStop-v1-"+WindowsIdentity.GetCurrent().User.Value;
      stopBus=new StopBus(group,()=>{if(armed&&!paused&&!shuttingDown)Stop("shared-stop",false);});
      keyboard=new KeyboardWatch(eventName,HandleKey);
      inbox=new PointerInbox(Reported);
      // DSH's window as it was before a helper that was killed shrank it.
      string marker=Environment.GetEnvironmentVariable("WCU_HOST_WINDOW_MARKER");
      HostCompact.MarkerPath=!String.IsNullOrEmpty(marker)?marker:tests?null:System.IO.Path.Combine(System.IO.Path.GetTempPath(),"dsh-wcu-host-window-"+WindowsIdentity.GetCurrent().User.Value+".txt");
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
    }
    void Tick() {
      compact.Step();
      if(progress!=null)progress.ReserveCompactWindow(compact.ReservedBounds);
      if (compact.Keep(PointerQueued())) RaiseOverlaysSoon();
      // A window the user is moving or resizing goes once they are done.
      if(progress!=null&&progressPreviewUntil!=DateTime.MaxValue&&DateTime.UtcNow>progressPreviewUntil&&!progress.Adjusting){progressPreviewUntil=DateTime.MinValue;CloseProgress();}
      if(progressCloseWhenIdle&&progress!=null&&!progress.Adjusting)CloseProgress();
      TrackProgressPointer();

      double elapsed = hideAt == DateTime.MaxValue ? -1 : (DateTime.UtcNow - hideAt).TotalMilliseconds;
      if (elapsed >= 160) { HideFrames(); HidePointer(); ForgetAgentPointer(); compact.Restore(); armed = false; CursorSkin.Restore(); hideAt = DateTime.MaxValue; SyncTimer(); return; }
      byte alpha = elapsed >= 0 ? (byte)Math.Max(0, 255 * (1 - elapsed / 160)) : (byte)255;
      if(armed&&!paused)RefreshDisplays(false);
      UpdatePointer(alpha);
      PresentBanner(alpha);
      SyncTimer();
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
      bool active = !shuttingDown && (armed || hideAt != DateTime.MaxValue || frames.Count > 0 || pointer != null || progress != null || compact.Animating);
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

    void SystemEventsSubscribe() { Microsoft.Win32.SystemEvents.DisplaySettingsChanged += DisplaysChanged; Microsoft.Win32.SystemEvents.SessionSwitch += SessionChanged; Microsoft.Win32.SystemEvents.UserPreferenceChanged += PreferencesChanged; }
    // A pointer size or scheme change arrives as a preference change; measure the arrow again.
    void PreferencesChanged(object sender,Microsoft.Win32.UserPreferenceChangedEventArgs args) {
      if (shuttingDown) return;
      // Nothing to measure: DSH's pointer does not depend on the user's arrow.
    }
    void SessionChanged(object sender,Microsoft.Win32.SessionSwitchEventArgs args) {
      lock(keyState){physicalDown.Clear();swallowed.Clear();}
      if(keyboard!=null)keyboard.Reinstall();
      DisplaysChanged(sender,EventArgs.Empty);
    }
    void DisplaysChanged(object sender, EventArgs args) {
      if (shuttingDown) return;
      try { dispatcher.BeginInvoke((Action)delegate { RefreshDisplays(true); UpdatePointer(255); SyncTimer(); }); } catch (InvalidOperationException) { }
    }
    bool RefreshDisplays(bool force) {
      if(!force&&DateTime.UtcNow<nextDisplayPoll)return false;
      nextDisplayPoll=DateTime.UtcNow.AddMilliseconds(500);
      bool nextDark = Pill.WindowsAppUsesDarkTheme();
      if (nextDark != darkBanner) {
        darkBanner = nextDark;
        foreach (var pill in pills) pill.SetDarkTheme(darkBanner);
      }
      Rectangle[] next=testMode&&testDisplays!=null?testDisplays:Native.ActiveDisplays();
      string signature=String.Join(";",Array.ConvertAll(next,delegate(Rectangle r){return Native.DisplayIdentity(r);}));
      if(signature==displaySignature){foreach(var frame in frames)Native.KeepOnTop(frame.Handle);foreach(var pill in pills)Native.KeepOnTop(pill.Handle);if(pointer!=null)Native.KeepOnTop(pointer.Handle);return false;}
      displays=next;displaySignature=signature;displayRevision++;
      HideFrames();HidePointer();
      if(armed&&!paused&&indicator)ShowFrames();
      return true;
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
            object id;command.TryGetValue("id",out id);Emit(new {id=id,ok=true,composing=Composing()});continue;
          }
          dispatcher.BeginInvoke((Action)(() => Dispatch(command)));
        }
      } catch (Exception error) { Console.Error.WriteLine(error.Message); }
      finally { try { cancel.Set(); } catch (ObjectDisposedException) { } try { dispatcher.BeginInvoke((Action)(() => ExitThread())); } catch (InvalidOperationException) { } }
    }
    static T Get<T>(Dictionary<string,object> command, string name, T fallback) {
      object value; return command.TryGetValue(name, out value) ? (T)Convert.ChangeType(value, typeof(T)) : fallback;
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
          string prevShortcut = stopShortcut;
          ConfigureShortcut(Get(command, "stopShortcut", stopShortcut));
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
          UpdatePointer(255);
        } else if (action == "progress") {
          bool enabled=Get(command,"enabled",false),preview=Get(command,"preview",false);
          object supplied;
          var data=command.TryGetValue("progress",out supplied)?supplied as Dictionary<string,object>:null;
          var settings=command.TryGetValue("settings",out supplied)?supplied as Dictionary<string,object>:null;
          bool settingEnabled=settings==null||Get(settings,"progressOverlayEnabled",true);
          if(progressSettingEnabled&&!settingEnabled){progressPreviewUntil=DateTime.MinValue;dismissedTurnKey=null;}
          progressSettingEnabled=settingEnabled;
          if(preview){dismissedTurnKey=null;progressPreviewUntil=DateTime.UtcNow.AddSeconds(60);}
          if(!enabled){lastTurnKey="";dismissedTurnKey=null;}
          else if(!preview){
            string explicitKey=Get(command,"turnKey","");
            long startedAt=ProgressFrame.Whole(data,"startedAt");
            string currentTurnKey=explicitKey!=""?explicitKey:(startedAt>0?startedAt.ToString():"active");
            lastTurnKey=currentTurnKey;
            if(dismissedTurnKey!=null&&currentTurnKey!=dismissedTurnKey)dismissedTurnKey=null;
            if(dismissedTurnKey!=null){Emit(new {id=id,ok=true,progressVisible=false});return;}
          }
          bool leavingPreview=enabled&&!preview&&progressPreviewUntil!=DateTime.MaxValue&&progressPreviewUntil!=DateTime.MinValue;
          if(enabled&&!preview)progressPreviewUntil=DateTime.MaxValue;
          if(!enabled&&(progressPreviewUntil==DateTime.MaxValue||DateTime.UtcNow>=progressPreviewUntil)){if(progress!=null&&progress.Adjusting)progressCloseWhenIdle=true;else CloseProgress();}
          else {
            progressCloseWhenIdle=false;
            bool fresh=progress==null;
            if(fresh){progress=new ProgressFrame(delegate(Dictionary<string,object> patch,Dictionary<string,object> baseline){Emit(new {kind="progress-layout",patch=patch,@base=baseline});},delegate {
              bool wasPreview=(progressPreviewUntil!=DateTime.MinValue&&progressPreviewUntil!=DateTime.MaxValue&&DateTime.UtcNow<progressPreviewUntil)||(progress!=null&&progress.IsPreview);
              progressPreviewUntil=DateTime.MinValue;
              if(!wasPreview&&lastTurnKey!="")dismissedTurnKey=lastTurnKey;
              CloseProgress();
            });progressAvailable=true;}
            progress.Configure(settings,Get(command,"remoteIndicatorVisible",true));
            lock(keyState){int savedKey=stopKey,savedModifiers=stopModifiers;string savedShortcut=stopShortcut;
            ConfigureShortcut(settings!=null?Get(settings,"progressLockShortcut",""):"");progressKey=stopKey;progressModifiers=stopModifiers;
            stopKey=savedKey;stopModifiers=savedModifiers;stopShortcut=savedShortcut;}
            if(enabled)progress.UpdateProgress(data);
            if(fresh)progress.Show();
            // The adjustment preview unlocks only while it lasts; the saved lock
            // state is untouched unless the user toggles it themselves.
            if(preview)progress.BeginPreview();else if(leavingPreview)progress.EndPreview();
          }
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
          testOverlayCursor=new Native.Point(Get(command,"x",0),Get(command,"y",0));
          int flags=Get(command,"hookFlags",-1);
          if(flags>=0){if(pointerWatch==null)pointerWatch=new PointerWatch();pointerWatch.TestFeed(Get(command,"x",0),Get(command,"y",0),flags,(ulong)Get<long>(command,"extra",(flags&1)!=0?(long)(ulong)KeyboardWatch.InputMarker:0L));}
          TrackProgressPointer();
        } else if(action=="test_progress_backdrop"&&testMode){
          if(progress!=null)progress.ShowTestBackdrop();
        } else if(action=="test_progress_resize_redraw"&&testMode){
          if(progress!=null)progress.TestResizeRedraw(Get(command,"enabled",true));
        } else if(action=="test_block_ui_stop"&&testMode){
          new Thread(()=>{Thread.Sleep(80);keyboard.TestStop();}){IsBackground=true}.Start();
          Thread.Sleep(Get(command,"milliseconds",500));
        } else if (action == "configure") {
          string prevShortcut = stopShortcut;
          ConfigureShortcut(Get(command, "stopShortcut", ""));
          stopHintOn = Get(command, "indicatorStopHint", stopHintOn);
          ConfigureVisibility(Get(command,"remoteIndicatorVisible",remoteVisible));
          cursorIndicator = Get(command, "cursorIndicatorEnabled", cursorIndicator); replaceCursor = Get(command, "replaceCursor", replaceCursor); UpdatePointer(255);
          compactWindow = Get(command, "compactWindow", compactWindow); if (!compactWindow) compact.Restore();
          StopLabel nextHint = StopHint();
          bool hintChanged = !nextHint.Equals(hint); hint = nextHint;
          if ((prevShortcut != stopShortcut || hintChanged) && armed && !paused && indicator && frames.Count > 0) { HideFrames(); ShowFrames(); }
        } else if (action == "end") {
          hideAt = DateTime.UtcNow.AddMilliseconds(idleMs);
        } else if (action == "stop") {
          Stop("user");
        } else if (action == "resume") {
          paused = false; armed = false; cancel.Reset(); HideFrames(); HidePointer(); ForgetAgentPointer(); compact.Restore(); CursorSkin.Restore(); hideAt = DateTime.MaxValue;
        } else if (action == "close") {
          cancel.Set(); CursorSkin.Restore(); compact.Restore(); FinishCompact(); ExitThread();
        } else if (action == "test_key" && testMode) {
          bool injected=Get(command,"injected",false);
          uint flags=(uint)Get<long>(command,"flags",injected?0x10L:0L);
          ulong extra=(ulong)Get<long>(command,"extra",injected?(long)(ulong)KeyboardWatch.InputMarker:0L);
          object systemDown; testSystemDown = command.TryGetValue("systemDown", out systemDown) && systemDown != null ? (bool?)Convert.ToBoolean(systemDown) : null;
          consumed = HandleKey(Get(command, "vk", 0), KeyboardWatch.OwnInput(flags,new UIntPtr(extra)), Get(command, "down", true));
        } else if (action == "test_ime" && testMode) {
          object native; testIme = command.TryGetValue("native", out native) && native != null ? (bool?)Convert.ToBoolean(native) : null;
        } else if (action == "test_render" && testMode) {
          using (var image = Frame.Draw(1200, 675, Get(command, "indicatorText", text), Get(command, "indicatorPosition", "top"), (float)Get(command, "scale", 0.0), new StopLabel(Get(command, "stopKeys", ""), Get(command, "stopHint", "")), Get(command, "darkTheme", false))) image.Save(Get(command, "path", ""), ImageFormat.Png);
        } else if (action == "test_render_pointer" && testMode) {
          float zoom=(float)Get(command,"scale",2.0);
          using (var image = Get(command,"skin",false) ? CursorSkin.DrawArrow(zoom) : PointerFrame.Draw(zoom, (float)Get(command,"ripple",-1.0), 0f, Get(command,"arrow",true))) image.Save(Get(command, "path", ""), ImageFormat.Png);
        } else if (action == "test_pointer_source" && testMode) {
          testPointerPoint=new Native.Point(Get(command,"x",200),Get(command,"y",200)); agentTarget=null; UpdatePointer(255);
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
          var resting=ProgressFrame.PresetBounds(primary,presetSize,position,Rectangle.Empty);
          var reserved=ProgressFrame.PresetBounds(primary,presetSize,position,compactBounds);
          Emit(new { id=id,ok=true,compact=new[]{compactBounds.X,compactBounds.Y,compactBounds.Width,compactBounds.Height},
            resting=new[]{resting.X,resting.Y,resting.Width,resting.Height},reserved=new[]{reserved.X,reserved.Y,reserved.Width,reserved.Height} }); return;
        } else if(action=="test_displays"&&testMode) {
          object supplied;if(!command.TryGetValue("displays",out supplied)||!(supplied is System.Collections.IEnumerable))throw new ArgumentException("Displays array required");
          var next=new List<Rectangle>();
          foreach(var item in (System.Collections.IEnumerable)supplied){var r=item as Dictionary<string,object>;if(r==null)throw new ArgumentException("Display object required");int width=Get(r,"width",0),height=Get(r,"height",0);if(width<64||height<64||width>8192||height>8192)throw new ArgumentException("Invalid test display size");next.Add(new Rectangle(Get(r,"left",0),Get(r,"top",0),width,height));}
          testDisplays=next.ToArray();nextDisplayPoll=DateTime.MinValue;
        } else if(action=="test_restore_displays"&&testMode) {
          testDisplays=null;nextDisplayPoll=DateTime.MinValue;
        } else if (action != "status") throw new InvalidOperationException("Unknown takeover command");
        ApplyCaptureVisibility();
        SyncTimer();
        if (testMode || action == "status") {
          Native.Point livePoint; bool liveCursorAvailable=Native.GetCursorPos(out livePoint);
          Emit(new { id = id, ok = true, armed = armed, paused = paused, cancelled = cancel.WaitOne(0), consumed = consumed, keyboardInstalls = keyboard != null ? keyboard.Installs : 0, uiWindowCount=Application.OpenForms.Count, stopShortcut = stopShortcut, windows = frames.Count, progressVisible=progress!=null, progressWindow=progress!=null?progress.Handle.ToInt64():0, progressClickThrough=progress!=null&&progress.ClickThrough, progressContent=progress!=null?progress.Content:null, progressLocked=progress!=null&&progress.Locked, progressHover=progress!=null?progress.HoverStatus():null, pointerWatchActive=pointerWatch!=null&&pointerWatch.Active, progressReading=progress!=null?progress.ReadingStatus():null, progressOpacity=progress!=null?progress.BackgroundOpacity:0, progressBounds=progress!=null?new {x=progress.Left,y=progress.Top,width=progress.Width,height=progress.Height}:null, remoteIndicatorVisible=remoteVisible, overlayCaptureExcluded=frames.Count>0&&frames.TrueForAll(frame=>frame.CaptureExcluded)&&pills.TrueForAll(pill=>pill.CaptureExcluded), overlayClickThrough=frames.Count>0&&frames.TrueForAll(frame=>frame.ClickThrough)&&pills.TrueForAll(pill=>pill.ClickThrough), banners=pills.Count, cursorSkin=CursorSkin.Applied, replaceCursor=replaceCursor, displayRevision=displayRevision, displays=Array.ConvertAll(displays,r=>new {left=r.Left,top=r.Top,width=r.Width,height=r.Height}), overlayBounds=frames.ConvertAll(frame=>new {left=frame.DisplayBounds.Left,top=frame.DisplayBounds.Top,width=frame.DisplayBounds.Width,height=frame.DisplayBounds.Height}), cursorError = cursorError, liveCursorAvailable = liveCursorAvailable, pointerSource = testPointerPoint.HasValue ? "test-seam" : "windows", pointerVisible = pointer != null, pointerClickThrough = pointer != null && pointer.ClickThrough, pointerCaptureExcluded = pointer != null && pointer.CaptureExcluded, agentPointer = agentTarget.HasValue ? new { x = agentTarget.Value.x, y = agentTarget.Value.y, shownX = (int)Math.Round(agentShown.X), shownY = (int)Math.Round(agentShown.Y) } : null, hostCompact = compact.Active, hostCompactWindow = compact.Window.ToInt64(), hostCompactOnTop = compact.OnTop, hostCompactRaises = compact.Raises, hostCompactHeld = compact.Held, foreground = Native.GetForegroundWindow().ToInt64() });
        } else {
          Emit(new { id = id, ok = true, armed = armed, paused = paused, cancelled = cancel.WaitOne(0) });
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
      bool commit = vk == 0x20 || vk == 0x0D || vk == 0x1B || vk == 0x09 || (vk >= 0x30 && vk <= 0x39) || (vk >= 0x60 && vk <= 0x69) || (vk >= 0xBB && vk <= 0xC0) || (vk >= 0xDB && vk <= 0xDD);
      if (commit) commitIndex = keyCount;
    }
    // The user is in the middle of input-method text: a letter came last,
    // within 4 s, and the window in front has its input method in native mode
    // (or does not say). Low disruption waits for it before borrowing input.
    bool Composing() {
      long letter, commit, at, now = composeClock.ElapsedMilliseconds;
      lock (keyState) { letter = letterIndex; commit = commitIndex; at = letterAt; }
      if (letter < 0 || letter < commit || now - at > 4000) return false;
      bool? native = testMode && testIme.HasValue ? testIme : Native.ImeNative();
      return native != false;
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
    bool HandleKey(int vk, bool ownInput, bool down) { lock(keyState) {
      if (ownInput) return false;
      // Swallow a release only when its press was swallowed and Windows has the
      // key up as well. A press can reach Windows anyway: a hook call that runs
      // past LowLevelHooksTimeout is passed on. Swallowing its release would then
      // leave the key down for every app, and a stuck Esc cancels every drag and
      // drop until it is pressed again (#99). The hook runs before Windows updates
      // the key's asynchronous state, so GetAsyncKeyState still shows the press.
      if (!down) { physicalDown.Remove(vk); return swallowed.Remove(vk) && !SystemKeyDown(vk); }
      physicalDown.Add(vk);
      TrackComposition(vk);
      if (swallowed.Contains(vk)) return true;
      int modifiers = 0; foreach (int key in physicalDown) modifiers |= Modifier(key);
      if(progressAvailable&&progressKey!=0&&vk==progressKey&&modifiers==progressModifiers&&!(armed&&!paused&&vk==stopKey&&modifiers==stopModifiers)){
        swallowed.Add(vk);if(dispatcher.InvokeRequired)dispatcher.BeginInvoke((Action)(()=>{if(progress!=null)progress.SetLocked(!progress.Locked,true);}));else progress.SetLocked(!progress.Locked,true);return true;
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
      cancel.Set();paused=true;armed=false;
      if(broadcast)stopBus.Publish();
      Action draw=()=>{hideAt=DateTime.MaxValue;HideFrames();HidePointer();ForgetAgentPointer();CursorSkin.Restore();compact.Restore();SyncTimer();};
      if(dispatcher.InvokeRequired){
        try{dispatcher.BeginInvoke(draw);}catch(InvalidOperationException){}
        ThreadPool.QueueUserWorkItem(_=>Emit(new {kind="stopped",reason=reason}));
      }else{draw();Emit(new {kind="stopped",reason=reason});}
    }
    void ShowFrames() {
      foreach (var bounds in displays) {
        float scale = Native.ScaleForDisplay(bounds); bool visible = remoteVisible&&captureDepth==0;
        var frame = new Frame(bounds, visible, scale); frames.Add(frame); frame.Show(); frame.Present(255);
        var pill = new PillWindow(bounds, text, hint, position, visible, scale, darkBanner); pills.Add(pill); pill.Show(); pill.Present(255, breatheClock.ElapsedMilliseconds);
      }
    }
    void HideFrames() { foreach (var frame in frames) frame.Dispose(); frames.Clear(); foreach (var pill in pills) pill.Dispose(); pills.Clear(); }
    // The edge glow breathes (its opacity only) and the pill slides in, fades
    // in and pulses its dot; both fade out together when the series ends.
    const double BreatheMs = 2600;
    long glowAt = -1000;
    void PresentBanner(byte alpha) {
      if (frames.Count == 0 && pills.Count == 0) return;
      long clock = breatheClock.ElapsedMilliseconds;
      double breathe = .5 - .5 * Math.Cos(2 * Math.PI * (clock % (long)BreatheMs) / BreatheMs);
      byte glow = (byte)Math.Round(alpha * (1 - .26 * breathe));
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
    void ForgetAgentPointer() { agentTarget = null; rippleAt = DateTime.MinValue; }
    // Every point the backend reports. DSH's corner window comes forward again
    // once DSH works outside it; the overlays then go back above it soon.
    void Reported(int x, int y, bool click) {
      if (shuttingDown) return;
      if (compact.Reach(x, y, PointerQueued())) RaiseOverlaysSoon();
      PointTo(x, y, click);
    }
    bool PointerQueued() { Native.Msg message; return inbox != null && Native.PeekMessage(out message, inbox.Handle, PointerInbox.Move, PointerInbox.Click, 0); }
    void RaiseOverlaysSoon() { DateTime soon = DateTime.UtcNow.AddMilliseconds(80); if (soon < nextDisplayPoll) nextDisplayPoll = soon; }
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
      float breathe = (float)(.5 - .5 * Math.Cos(2 * Math.PI * (breatheClock.ElapsedMilliseconds % 2400) / 2400.0));
      cursorError = 0;
      if (pointer == null) { pointer = new PointerFrame(remoteVisible&&captureDepth==0); pointer.Update(point, alpha, ripple, breathe, !skin); pointer.Show(); }
      else pointer.Update(point, alpha, ripple, breathe, !skin);
    }
    // Before the process ends: the restore runs to its end at once.
    void FinishCompact() { for (int i = 0; i < 40 && compact.Animating; i++) { Thread.Sleep(10); compact.Step(); } }
    void HidePointer() { if (pointer != null) { pointer.Dispose(); pointer = null; } }
    void CloseProgress() {
      progressAvailable=false;
      progressCloseWhenIdle=false;
      if(progress!=null){progress.Dispose();progress=null;}
      if(pointerWatch!=null){pointerWatch.Dispose();pointerWatch=null;}
      SyncTimer();
    }
    // The overlay's lock button answers the user's own pointer only. The hook
    // runs only while a locked (or hover-unlocked) overlay is on screen.
    void TrackProgressPointer() {
      if(progress==null||progress.IsDisposed||!progress.IsHandleCreated)return;
      bool watching=progress.WantsPointer;
      if(watching&&pointerWatch==null)pointerWatch=new PointerWatch();
      else if(!watching&&pointerWatch!=null){pointerWatch.Dispose();pointerWatch=null;}
      if(!watching)return;
      Native.Point cursor,moved;
      if(testMode&&testOverlayCursor.HasValue)cursor=testOverlayCursor.Value;
      else if(!Native.GetCursorPos(out cursor))return;
      // The cursor must still be where the user's last local/remote move left it;
      // DSH moving it elsewhere (SetCursorPos) breaks the match.
      bool userPointer=pointerWatch.Latest(out moved)&&Math.Abs(moved.x-cursor.x)<=2&&Math.Abs(moved.y-cursor.y)<=2;
      progress.TrackPointer(cursor,userPointer);
    }
    protected override void Dispose(bool disposing) {
      if (disposing && !shuttingDown) {
        shuttingDown = true; framesWanted = false; frameWake.Set(); cancel.Set(); timer.Stop(); timer.Dispose(); HideFrames(); HidePointer(); CursorSkin.Restore(); CloseProgress();
        compact.Restore(); FinishCompact(); if (inbox != null) inbox.Dispose();
        Microsoft.Win32.SystemEvents.DisplaySettingsChanged -= DisplaysChanged;
        Microsoft.Win32.SystemEvents.SessionSwitch -= SessionChanged;
        Microsoft.Win32.SystemEvents.UserPreferenceChanged -= PreferencesChanged;
        stopBus.Dispose();keyboard.Dispose();
        dispatcher.Dispose(); cancel.Dispose();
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
    Font bodyFont,headingFont,titleFont,footerFont;
    string header="",subheader="",bodyText="";
    string[] headings=new string[0];
    bool followOutput=true,remoteVisible=true,configuredLocked=true,configured,presenting,draggingThumb,revealedResult,previewUnlocked,hoverUnlocked,hoverBlocked=true,sizing;
    // Resting the pointer on the lock button this long unlocks the window; it
    // locks again once the pointer has been away from the window this long.
    internal const int HoverUnlockMs=400,HoverRelockMs=1500;
    DateTime hoverSince=DateTime.MinValue,awaySince=DateTime.MinValue;
    float hoverFraction;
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
    int Px(float n){return (int)Math.Round(n*scale);}
    int LineHeight {get{return Math.Max(Px(20),(int)Math.Ceiling(bodyFont.GetHeight())+Px(2));}}
    int TotalHeight {get{return lines.Count*LineHeight;}}
    int MaxScroll {get{return Math.Max(0,TotalHeight-viewport.Height);}}
    internal ProgressFrame(Action<Dictionary<string,object>,Dictionary<string,object>> callback,Action onClose){
      changed=callback;closeRequested=onClose;AutoScaleMode=AutoScaleMode.None;FormBorderStyle=FormBorderStyle.None;
      ShowInTaskbar=false;TopMost=true;StartPosition=FormStartPosition.Manual;
      MinimumSize=new Size(240,160);MaximumSize=new Size(1600,1600);
      SetStyle(ControlStyles.UserPaint|ControlStyles.AllPaintingInWmPaint|ControlStyles.OptimizedDoubleBuffer|ControlStyles.ResizeRedraw,true);
      SetFonts(1);LayoutBody();
    }
    void SetFonts(float next){
      if(bodyFont!=null){bodyFont.Dispose();headingFont.Dispose();titleFont.Dispose();footerFont.Dispose();}
      scale=next;bodyFont=new Font("Microsoft YaHei UI",14.667f*scale,FontStyle.Regular,GraphicsUnit.Pixel);
      headingFont=new Font("Microsoft YaHei UI",14.667f*scale,FontStyle.Bold,GraphicsUnit.Pixel);
      titleFont=new Font("Microsoft YaHei UI",14*scale,FontStyle.Bold,GraphicsUnit.Pixel);
      footerFont=new Font("Microsoft YaHei UI",11.5f*scale,FontStyle.Regular,GraphicsUnit.Pixel);
    }
    void RefreshDpi(){
      float next=1;try{next=Native.GetDpiForWindow(Handle)/96f;}catch(EntryPointNotFoundException){}
      if(testScale>0)next=testScale;next=Math.Max(1,Math.Min(4,next));
      if(Math.Abs(next-scale)>.01f){SetFonts(next);LayoutBody();}
    }
    protected override bool ShowWithoutActivation {get{return true;}}
    protected override CreateParams CreateParams {get{var p=base.CreateParams;p.ExStyle|=0x80000|0x80|0x08000000;if(Locked)p.ExStyle|=0x20;return p;}}
    protected override void OnHandleCreated(EventArgs e){base.OnHandleCreated(e);RefreshDpi();Native.ApplyDisplayAffinity(this,remoteVisible);}
    protected override void OnShown(EventArgs e){base.OnShown(e);Present();}
    internal bool ClickThrough {get{return (Native.GetWindowLong(Handle,-20)&0x08000020)==0x08000020;}}
    static string TextValue(Dictionary<string,object> data,string key){object v;if(data==null||!data.TryGetValue(key,out v)||v==null)return "";string s=Convert.ToString(v);return s.Length>1200?s.Substring(s.Length-1200):s;}
    static int NumberValue(Dictionary<string,object> data,string key,int fallback){object v;return data!=null&&data.TryGetValue(key,out v)?Convert.ToInt32(v):fallback;}
    Rectangle PresetBounds() { return PresetBounds(Native.PrimaryWorkArea(),presetSize,presetPosition,compactBounds); }
    internal static Rectangle PresetBounds(Rectangle area,Size size,string position,Rectangle compactBounds) {
      int width=Math.Min(size.Width,area.Width),height=Math.Min(size.Height,area.Height);
      int xMargin=Math.Min(20,(area.Width-width)/2),yMargin=Math.Min(20,area.Height-height);
      int x=position.EndsWith("right")?area.Right-width-xMargin:area.Left+xMargin;
      int y=position.StartsWith("bottom")?area.Bottom-height-yMargin:area.Top+Math.Min(70,area.Height-height);
      var preferred=new Rectangle(x,y,width,height);
      if(!preferred.IntersectsWith(compactBounds))return preferred;
      var below=new Rectangle(x,compactBounds.Bottom+20,width,height);
      if(area.Contains(below)&&below.Bottom<=area.Bottom-yMargin)return below;
      int otherX=position.EndsWith("right")?area.Left+xMargin:area.Right-width-xMargin;
      var other=new Rectangle(otherX,area.Bottom-height-yMargin,width,height);
      return area.Contains(other)&&!other.IntersectsWith(compactBounds)?other:preferred;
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
          geometry=signature;if(!sizing&&Bounds!=new Rectangle(x,y,width,height))EmitLayout();
        } else {
          var next=position=="custom"?new Rectangle(x,y,width,height):PresetBounds();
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
    internal void SetLocked(bool locked,bool notify){if(notify)previewUnlocked=false;hoverUnlocked=false;hoverBlocked=locked;hoverSince=awaySince=DateTime.MinValue;hoverFraction=0;ApplyLock(locked);if(notify)changed(new Dictionary<string,object>{{"progressOverlayLocked",locked}},new Dictionary<string,object>{{"progressOverlayLocked",configuredLocked}});}
    void ApplyLock(bool locked){Locked=locked;draggingThumb=false;Capture=false;if(IsHandleCreated){int style=Native.GetWindowLong(Handle,-20);Native.SetWindowLong(Handle,-20,locked?style|0x20:style&~0x20);Native.SetWindowPos(Handle,IntPtr.Zero,0,0,0,0,0x37);}LayoutBody();Present();}
    // Clicking the open padlock locks the window now. A temporary unlock (hover
    // or preview) just ends; a window unlocked in the settings saves the locked
    // state, as the lock shortcut does.
    void LockNow(){bool save=!configuredLocked;previewUnlocked=false;SetLocked(true,save);}
    internal bool WantsPointer {get{return Locked||hoverUnlocked;}}
    // True while the user is adjusting the window, which then stays until they are done.
    internal bool Adjusting {get{return hoverUnlocked||sizing||draggingThumb;}}
    Rectangle LockZone {get{return new Rectangle(Width-Px(32),0,Px(32),Px(34));}}
    Rectangle CloseZone {get{return new Rectangle(Width-Px(60),0,Px(28),Px(34));}}
    // The padlock in the top-right corner is the lock button. While the window
    // passes the mouse through, resting the user's own pointer on it for a
    // moment unlocks the window, so it can be moved and resized; once the
    // pointer has been away for a while it locks again. The saved lock setting
    // is not changed, and DSH's own pointer moves never count (userPointer=false).
    internal void TrackPointer(Native.Point cursor,bool userPointer){
      if(IsDisposed)return;
      var now=DateTime.UtcNow;var at=new Point(cursor.x-Left,cursor.y-Top);
      if(Locked){
        bool over=LockZone.Contains(at);
        if(hoverBlocked){if(!over)hoverBlocked=false;return;}
        if(!(userPointer&&over)){if(hoverSince!=DateTime.MinValue){hoverSince=DateTime.MinValue;hoverFraction=0;Present();}return;}
        if(hoverSince==DateTime.MinValue)hoverSince=now;
        float fraction=(float)Math.Min(1,(now-hoverSince).TotalMilliseconds/HoverUnlockMs);
        if(fraction>=1){hoverSince=awaySince=DateTime.MinValue;hoverFraction=0;hoverUnlocked=true;ApplyLock(false);return;}
        if(fraction-hoverFraction>=.04f||hoverFraction==0){hoverFraction=Math.Max(.01f,fraction);Present();}
      } else if(hoverUnlocked){
        var near=new Rectangle(-Px(8),-Px(8),Width+Px(16),Height+Px(16));
        if(near.Contains(at)||sizing||draggingThumb){awaySince=DateTime.MinValue;return;}
        if(awaySince==DateTime.MinValue)awaySince=now;
        else if((now-awaySince).TotalMilliseconds>=HoverRelockMs)SetLocked(true,false);
      }
    }
    internal object HoverStatus(){var zone=LockZone;return new {unlocked=hoverUnlocked,preview=previewUnlocked,configuredLocked=configuredLocked,blocked=hoverBlocked,dwelling=hoverSince!=DateTime.MinValue,fraction=hoverFraction,away=awaySince!=DateTime.MinValue,sizing=sizing,lockZone=new{x=zone.X,y=zone.Y,width=zone.Width,height=zone.Height}};}
    internal void RequestClose(){closeRequested();}
    internal void EmitLayout(){
      var now=DateTime.UtcNow;string signature=Width+","+Height+","+Left+","+Top+",custom";
      emitted.RemoveAll(entry=>entry.Key==signature||(now-entry.Value).TotalSeconds>10);emitted.Add(new KeyValuePair<string,DateTime>(signature,now));
      changed(new Dictionary<string,object>{{"progressOverlayWidth",Width},{"progressOverlayHeight",Height},{"progressOverlayPosition","custom"},{"progressOverlayX",Left},{"progressOverlayY",Top},{"progressOverlayLocked",previewUnlocked||hoverUnlocked?configuredLocked:Locked}},baseline);
    }
    // The reading area holds whole lines only, so no line is ever cut in half
    // at its top or bottom edge. A locked window has no footer line.
    void LayoutBody(){
      if(bodyFont==null)return;
      int top=Px(subheader.Length==0?39:60),lineHeight=LineHeight;
      int available=Math.Max(lineHeight,ClientSize.Height-top-(Locked?Px(8):Px(26)));
      viewport=new Rectangle(Px(12),top,Math.Max(24,ClientSize.Width-Px(36)),Math.Max(1,available/lineHeight)*lineHeight);
      lines.Clear();
      using(var image=new Bitmap(1,1))using(var g=Graphics.FromImage(image))using(var format=(StringFormat)StringFormat.GenericTypographic.Clone()){
        format.FormatFlags|=StringFormatFlags.MeasureTrailingSpaces;
        int widest=Math.Max(8,(int)(viewport.Width/Math.Max(1f,bodyFont.Size*.2f)));
        foreach(string paragraph in bodyText.Replace("\r","").Split('\n')){
          bool heading=Array.IndexOf(headings,paragraph)>=0;Font font=heading?headingFont:bodyFont;
          if(paragraph.Length==0){lines.Add(new ReadingLine("",false));continue;}
          int at=0;while(at<paragraph.Length){
            int lo=1,hi=Math.Min(paragraph.Length-at,widest),best=1;
            while(lo<=hi){int mid=(lo+hi)/2;float width=g.MeasureString(paragraph.Substring(at,mid),font,Int32.MaxValue,format).Width;if(width<=viewport.Width){best=mid;lo=mid+1;}else hi=mid-1;}
            // Keep surrogate pairs and ordinary Latin words together when wrapping.
            if(at+best<paragraph.Length&&best>1&&Char.IsHighSurrogate(paragraph[at+best-1]))best--;
            if(at+best<paragraph.Length&&best>1&&"，。！？；：、）】》…,.!?;:)".IndexOf(paragraph[at+best])>=0)best--;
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
    protected override void OnResize(EventArgs e){base.OnResize(e);LayoutBody();Present();}
    protected override void OnLocationChanged(EventArgs e){base.OnLocationChanged(e);if(IsHandleCreated){RefreshDpi();Present();}}
    protected override void OnResizeEnd(EventArgs e){base.OnResizeEnd(e);if(!Locked)EmitLayout();}
    protected override void OnMouseDown(MouseEventArgs e){
      if(!Locked&&e.Button==MouseButtons.Left){if(LockZone.Contains(e.Location)){LockNow();return;}if(CloseZone.Contains(e.Location)){closeRequested();return;}if(e.X>=track.X-Px(6)&&e.Y>=track.Top&&e.Y<track.Bottom&&MaxScroll>0){if(thumb.Contains(e.Location)){draggingThumb=true;dragOffset=e.Y-thumb.Top;Capture=true;}else ScrollTo(scrollY+(e.Y<thumb.Top?-viewport.Height:viewport.Height));return;}}
      base.OnMouseDown(e);
    }
    protected override void OnMouseMove(MouseEventArgs e){if(draggingThumb&&!Locked)ScrollTo((int)((long)(e.Y-dragOffset-track.Top)*MaxScroll/Math.Max(1,track.Height-thumb.Height)));base.OnMouseMove(e);}
    protected override void OnMouseUp(MouseEventArgs e){draggingThumb=false;Capture=false;base.OnMouseUp(e);}
    protected override void OnMouseCaptureChanged(EventArgs e){if(!Capture)draggingThumb=false;base.OnMouseCaptureChanged(e);}
    protected override void WndProc(ref Message m){
      if(m.Msg==0x21){m.Result=new IntPtr(3);return;}
      if(m.Msg==0x020a){if(!Locked)ScrollWheel((short)(m.WParam.ToInt64()>>16));m.Result=IntPtr.Zero;return;}
      if(m.Msg==0x02e0){base.WndProc(ref m);RefreshDpi();Present();return;}
      if(m.Msg==0x0231)sizing=true;else if(m.Msg==0x0232)sizing=false;
      if(m.Msg==0x84){if(Locked){m.Result=new IntPtr(-1);return;}long value=m.LParam.ToInt64();int x=(short)(value&0xffff)-Left,y=(short)((value>>16)&0xffff)-Top;int edge=Px(6);if(x>=Width-Px(60)&&y<Px(34)){m.Result=new IntPtr(1);return;}int hit=y<edge?(x<edge?13:x>=Width-edge?14:12):y>=Height-edge?(x<edge?16:x>=Width-edge?17:15):x<edge?10:x>=Width-edge?11:y<Px(35)?2:1;m.Result=new IntPtr(hit);return;}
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
    static string Shorten(string text,int limit){text=text.Trim();return text.Length>limit?"…"+text.Substring(text.Length-limit+1):text;}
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
      text=RxBullet.Replace(text,"$1• ");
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
    // One heading per model step ("Step 3 · Scroll the page"), then the text DSH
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
      string status=TextValue(data,"status");
      string step=TextValue(data,"step");if(step==""||step=="0")step="1";
      long started=Whole(data,"startedAt"),ended=Whole(data,"endedAt");
      bool finished=ended>0&&(status=="done"||status=="failed"||status=="stopped");
      string took=started>0&&ended>=started?Words.Format("took",Math.Max(1,(long)Math.Round((ended-started)/1000.0))):"";
      if(finished)header=status=="done"?Words.Format(DoneHeaderKey(step),step,took):Words.Format(status=="failed"?"headerFailed":"headerStopped",step);
      else header=Words.Format("headerWorking",step,Words.Get(status=="thinking"?"statusThinking":status=="acting"?"statusActing":status=="replying"?"statusReplying":status=="stopped"?"statusStopped":"statusWorking"));
      // The plugin names each action; a bare tool name stands in for one it did not name.
      string action=TextValue(data,"action");if(action=="")action=TextValue(data,"tool");
      subheader=finished?"":action;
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
      if(!Locked){float x=Width-scale*46,y=scale*17.5f,d=scale*4.5f;g.DrawLine(closePen,x-d,y-d,x+d,y+d);g.DrawLine(closePen,x-d,y+d,x+d,y-d);}
    }
    Bitmap DrawSurface(){
      var image=new Bitmap(Math.Max(1,Width),Math.Max(1,Height),PixelFormat.Format32bppPArgb);
      using(var g=Graphics.FromImage(image)){
        g.Clear(Color.Transparent);g.SmoothingMode=SmoothingMode.AntiAlias;g.TextRenderingHint=TextRenderingHint.AntiAliasGridFit;
        using(var shape=Frame.Rounded(new RectangleF(.5f,.5f,Width-1,Height-1),Px(8)))using(var bg=new SolidBrush(Color.FromArgb((int)Math.Round(BackgroundOpacity*255),25,29,38)))using(var border=new Pen(Color.FromArgb(140,117,161,218),1)){g.FillPath(bg,shape);g.DrawPath(border,shape);}
        using(var fg=new SolidBrush(Color.FromArgb(255,246,247,250)))using(var muted=new SolidBrush(Color.FromArgb(245,185,198,216)))using(var shadow=new SolidBrush(Color.FromArgb(150,0,0,0)))using(var pen=new Pen(Color.FromArgb(235,203,216,232),Px(1.3f)))using(var format=(StringFormat)StringFormat.GenericTypographic.Clone()){
          format.FormatFlags|=StringFormatFlags.NoWrap|StringFormatFlags.MeasureTrailingSpaces;format.Trimming=StringTrimming.EllipsisCharacter;
          float halo=Math.Max(1f,scale*.75f);
          Shadowed(g,header,titleFont,fg,shadow,new RectangleF(Px(12),Px(10),Math.Max(10,Width-Px(Locked?52:68)),Px(24)),format,halo);
          DrawButtons(g,pen);
          if(subheader!="")Shadowed(g,subheader,footerFont,muted,shadow,new RectangleF(Px(12),Px(36),Math.Max(10,Width-Px(24)),Px(21)),format,halo);
          var clip=g.Save();g.SetClip(viewport);int first=scrollY/LineHeight,last=Math.Min(lines.Count,(scrollY+viewport.Height)/LineHeight+1);
          for(int i=first;i<last;i++){var line=lines[i];Font font=line.heading?headingFont:bodyFont;Brush brush=line.heading?muted:fg;float x=viewport.X,y=viewport.Y+i*LineHeight-scrollY;g.DrawString(line.text,font,shadow,new PointF(x+halo,y+halo),format);g.DrawString(line.text,font,brush,new PointF(x,y),format);}
          g.Restore(clip);
          if(!Locked)Shadowed(g,Words.Get(hoverUnlocked?"hintUnlocked":previewUnlocked?"hintPreview":"hintAdjust"),footerFont,muted,shadow,new RectangleF(Px(12),Height-Px(22),Math.Max(10,Width-Px(24)),Px(20)),format,halo);
        }
        // The translucent scrollbar appears only when there is more to read.
        if(MaxScroll>0){
          using(var shape=Frame.Rounded(track,Math.Max(1,Px(3))))using(var brush=new SolidBrush(Color.FromArgb(32,220,229,242)))g.FillPath(brush,shape);
          using(var shape=Frame.Rounded(thumb,Math.Max(1,Px(3))))using(var brush=new SolidBrush(Color.FromArgb(112,220,229,242)))g.FillPath(brush,shape);
        }
      }return image;
    }
    void Present(){
      if(presenting||!IsHandleCreated||IsDisposed||Width<1||Height<1)return;presenting=true;
      try{using(var image=DrawSurface()){IntPtr dc=Native.CreateCompatibleDC(IntPtr.Zero),bitmap=image.GetHbitmap(Color.FromArgb(0)),previous=Native.SelectObject(dc,bitmap);try{var dest=new Native.Point(Left,Top);var origin=new Native.Point(0,0);var size=new Native.Size(Width,Height);var blend=new Native.Blend{op=0,flags=0,alpha=255,format=1};if(!Native.UpdateLayeredWindow(Handle,IntPtr.Zero,ref dest,ref size,dc,ref origin,0,ref blend,2))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(),"Could not present progress overlay");paints++;}finally{Native.SelectObject(dc,previous);Native.DeleteObject(bitmap);Native.DeleteDC(dc);}}}finally{presenting=false;}
    }
    protected override void OnPaint(PaintEventArgs e){Present();}
    internal object ReadingStatus(){return new {scrollbar=true,position=scrollY,maximum=Math.Max(0,TotalHeight-1),page=viewport.Height,atBottom=scrollY>=MaxScroll-2,following=followOutput,text=bodyText,lineHeight=LineHeight,emPixels=bodyFont.Size,viewport=new{x=viewport.X,y=viewport.Y,width=viewport.Width,height=viewport.Height},resizeRedraw=GetStyle(ControlStyles.ResizeRedraw),paints=paints,dpiScale=scale,textAlpha=255,backgroundAlpha=(int)Math.Round(BackgroundOpacity*255),scrollbarTrackAlpha=MaxScroll>0?32:0,scrollbarThumbAlpha=MaxScroll>0?112:0,thumb=new{x=thumb.X,y=thumb.Y,width=thumb.Width,height=thumb.Height},wrappedLines=lines.Count};}
    internal void ScrollLines(int count){ScrollTo(scrollY+count*LineHeight);}
    internal void ScrollWheel(int delta){wheelRemainder+=delta;int notches=wheelRemainder/120;wheelRemainder%=120;if(notches!=0){int n=SystemInformation.MouseWheelScrollLines;ScrollTo(scrollY-notches*(n<0?viewport.Height:Math.Max(1,n)*LineHeight));}}
    internal int TestHitAt(int x,int y){return Native.SendMessage(Handle,0x0084,IntPtr.Zero,new IntPtr(((Top+y)&0xffff)<<16|((Left+x)&0xffff))).ToInt32();}
    internal void TestCloseClick(){Native.SendMessage(Handle,0x0201,new IntPtr(1),new IntPtr((Px(18)<<16)|(Width-Px(46))));}
    internal void TestLockClick(){Native.SendMessage(Handle,0x0201,new IntPtr(1),new IntPtr((Px(18)<<16)|(Width-Px(18))));}
    internal void TestResizeRedraw(bool enabled){SetStyle(ControlStyles.ResizeRedraw,enabled);}
    internal void TestDpi(float next){testScale=next;RefreshDpi();Present();}
    internal void TestScrollbar(int x,int y,int endY){OnMouseDown(new MouseEventArgs(MouseButtons.Left,1,x,y,0));OnMouseMove(new MouseEventArgs(MouseButtons.Left,0,x,endY,0));OnMouseUp(new MouseEventArgs(MouseButtons.Left,1,x,endY,0));}
    sealed class TestBackdrop : Form {protected override bool ShowWithoutActivation {get{return true;}}}
    internal void ShowTestBackdrop(){if(testBackdrop==null){testBackdrop=new TestBackdrop{FormBorderStyle=FormBorderStyle.None,ShowInTaskbar=false,TopMost=true,BackColor=Color.FromArgb(40,40,40),StartPosition=FormStartPosition.Manual,Bounds=new Rectangle(Left-4,Top-4,1000,900)};testBackdrop.Show();Native.KeepOnTop(Handle);}}
    internal object CaptureProgress(string path,bool screen){
      if(screen&&testBackdrop==null)throw new InvalidOperationException("Screen capture requires a synthetic backdrop");
      using(var bitmap=DrawSurface()){if(screen)using(var g=Graphics.FromImage(bitmap)){g.CompositingMode=CompositingMode.SourceCopy;g.CopyFromScreen(Left,Top,0,0,new Size(Width,Height));}int stray=0;for(int y=Px(8);y<Math.Min(Px(34),Height);y++)for(int x=Px(12);x<Width-Px(55);x++){Color c=bitmap.GetPixel(x,y);if(c.B-c.R>65&&c.B-c.G>20)stray++;}bitmap.Save(path,ImageFormat.Png);return new {strayHeaderPixels=stray,width=Width,height=Height};}
    }
    protected override void Dispose(bool disposing){if(disposing){if(testBackdrop!=null)testBackdrop.Dispose();if(bodyFont!=null){bodyFont.Dispose();headingFont.Dispose();titleFont.Dispose();footerFont.Dispose();}}base.Dispose(disposing);}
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
    internal void Update(Native.Point point, byte alpha, float ripple, float breathe, bool arrow) {
      float zoom=Zoom(point);
      string key=zoom+"|"+(ripple<0?-1:(int)(ripple*40))+"|"+(int)(breathe*24)+"|"+arrow;
      if(key==drawn&&bitmap!=IntPtr.Zero&&point.x==placed.x&&point.y==placed.y&&alpha==placedAlpha)return;
      placed=point;placedAlpha=alpha;
      if(key!=drawn||bitmap==IntPtr.Zero)using(var image=Draw(zoom,ripple,breathe,arrow)) {
        IntPtr next=image.GetHbitmap(Color.FromArgb(0));
        IntPtr selected=Native.SelectObject(dc,next);
        if(bitmap==IntPtr.Zero)previous=selected; else Native.DeleteObject(bitmap);
        bitmap=next;drawn=key;
      }
      var bounds=LayoutForPoint(point,Rectangle.Empty,zoom);
      var destination=new Native.Point(bounds.X,bounds.Y);var origin=new Native.Point(0,0);var size=new Native.Size(bounds.Width,bounds.Height);
      var blend=new Native.Blend { op=0,flags=0,alpha=alpha,format=1 };
      if(!Native.UpdateLayeredWindow(Handle,IntPtr.Zero,ref destination,ref size,dc,ref origin,0,ref blend,2))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(),"Could not present pointer indicator");
    }
    // The triangle in 96-DPI units from the tip: the left edge straight down
    // and the head leaning right like the Windows arrow, with a notched back.
    static readonly PointF[] Shape = { new PointF(1.2f,1.2f), new PointF(13.2f,11.6f), new PointF(5.7f,11.8f), new PointF(1.2f,17f) };
    internal static Bitmap Draw(float zoom, float ripple, float breathe, bool arrow = true) {
      int size=(int)Math.Ceiling(Canvas*zoom);
      var image=new Bitmap(size,size,PixelFormat.Format32bppPArgb);
      using(var g=Graphics.FromImage(image)) {
        g.Clear(Color.Transparent);g.SmoothingMode=SmoothingMode.AntiAlias;g.ScaleTransform(zoom,zoom);
        // The glow centres on the triangle's body, not its tip.
        float cx=HotX+6,cy=HotY+8,radius=34+4*breathe;
        using(var spot=new GraphicsPath()) {
          spot.AddEllipse(cx-radius,cy-radius,radius*2,radius*2);
          int core=(int)(150-30*breathe);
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
      if(dc!=IntPtr.Zero) { if(bitmap!=IntPtr.Zero){Native.SelectObject(dc,previous);Native.DeleteObject(bitmap);}Native.DeleteDC(dc);dc=IntPtr.Zero; }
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
    static string Marker { get { return System.IO.Path.Combine(System.IO.Path.GetTempPath(), "dsh-wcu-cursor-skin-" + WindowsIdentity.GetCurrent().User.Value + ".flag"); } }
    internal const float Canvas = 32f, Tip = 2f;
    internal static Bitmap DrawArrow(float zoom) {
      int size = (int)Math.Ceiling(Canvas * zoom);
      var image = new Bitmap(size, size, PixelFormat.Format32bppArgb);
      using (var g = Graphics.FromImage(image)) { g.Clear(Color.Transparent); g.SmoothingMode = SmoothingMode.AntiAlias; g.ScaleTransform(zoom, zoom); PointerFrame.DrawTriangle(g, Tip, Tip); }
      return image;
    }
    static IntPtr Create(float zoom) {
      using (var image = DrawArrow(zoom)) {
        IntPtr icon = image.GetHicon();
        Native.IconInfo info;
        bool read = Native.GetIconInfo(icon, out info);
        Native.DestroyIcon(icon);
        if (!read) return IntPtr.Zero;
        int hot = (int)Math.Round((Tip + 1.2f) * zoom);
        info.icon = false; info.hotX = hot; info.hotY = hot;
        IntPtr cursor = Native.CreateIconIndirect(ref info);
        if (info.mask != IntPtr.Zero) Native.DeleteObject(info.mask);
        if (info.color != IntPtr.Zero) Native.DeleteObject(info.color);
        return cursor;
      }
    }
    internal static void Apply() {
      if (Applied) return;
      if (Simulated) { Applied = true; return; }
      float zoom = 1f; try { zoom = Math.Max(1f, Math.Min(3f, Native.GetDpiForSystem() / 96f)); } catch (EntryPointNotFoundException) { }
      IntPtr cursor = Create(zoom);
      if (cursor == IntPtr.Zero) return;
      try { System.IO.File.WriteAllText(Marker, System.Diagnostics.Process.GetCurrentProcess().Id.ToString()); } catch (Exception) { }
      Applied = true;
      foreach (var id in Ids) { IntPtr copy = Native.CopyIcon(cursor); if (copy != IntPtr.Zero && !Native.SetSystemCursor(copy, id)) Native.DestroyIcon(copy); }
      Native.DestroyIcon(cursor);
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
    internal const int Move = 0x8051, Click = 0x8052;
    readonly Action<int,int,bool> report;
    internal PointerInbox(Action<int,int,bool> report) {
      this.report = report;
      CreateHandle(new CreateParams { Caption = "DSH-WCU-Pointer-" + System.Diagnostics.Process.GetCurrentProcess().Id, Parent = new IntPtr(-3) });
    }
    protected override void WndProc(ref Message message) {
      if (message.Msg == Move || message.Msg == Click) { report((int)message.WParam.ToInt64(), (int)message.LParam.ToInt64(), message.Msg == Click); return; }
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
    // The window rectangle whose visible frame (without the invisible resize
    // border) fills target.
    static Rectangle Outer(IntPtr window, Rectangle target) {
      Native.Rect outer, frame;
      if (!Native.GetWindowRect(window, out outer) || Native.DwmGetWindowAttribute(window, 9, out frame, Marshal.SizeOf(typeof(Native.Rect))) != 0) return target;
      int left = frame.left - outer.left, top = frame.top - outer.top, right = outer.right - frame.right, bottom = outer.bottom - frame.bottom;
      if (left < 0 || top < 0 || right < 0 || bottom < 0 || left > 32 || right > 32 || bottom > 32 || top > 32) return target;
      return Rectangle.FromLTRB(target.Left - left, target.Top - top, target.Right + right, target.Bottom + bottom);
    }
    internal static Rectangle CompactBounds(Rectangle work,Size visible,float scale) {
      int margin=Math.Min((int)(16*scale),Math.Min(work.Width,work.Height)/4);
      int width=Math.Min(Math.Min(visible.Width,work.Width-2*margin),Math.Max((int)(380*scale),Math.Min((int)(560*scale),(int)(work.Width*.3))));
      int height=Math.Min(Math.Min(visible.Height,work.Height-2*margin),Math.Max((int)(480*scale),Math.Min((int)(760*scale),(int)(work.Height*.66))));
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
      float scale = 1f; try { uint dpi = Native.GetDpiForWindow(found); if (dpi > 0) scale = dpi / 96f; } catch (EntryPointNotFoundException) { }
      var corner = CompactBounds(work,(maximized?work:original).Size,scale);
      // A maximized window first returns to normal (without activation) and
      // shrinks from the full work area.
      if (maximized) { Native.ShowWindowAsync(found, 4); from = work; }
      else from = original;
      to = maximized ? corner : Outer(found, corner);
      Begin(from, to); Raise();
    }
    Rectangle Current() { Native.Rect r; return Native.GetWindowRect(window, out r) ? r.Bounds : to; }
    void Begin(Rectangle start, Rectangle end) { from = start; to = end; started = DateTime.UtcNow; Step(); }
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
      Begin(Current(), maximized ? Native.WorkArea(window) : original);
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
      try { System.IO.File.WriteAllText(MarkerPath, String.Join(" ", Array.ConvertAll(values, v => v.ToString(System.Globalization.CultureInfo.InvariantCulture)))); } catch (Exception) { }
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

  // The edge glow, after the preview's CSS: a thin bright line, then two soft
  // DeepSeek-blue shadows falling off inward (6px + 28px blur, 10px + 80px).
  internal sealed class Frame : Form {
    internal static readonly Color BrandBlue = Color.FromArgb(77, 107, 254);
    readonly Rectangle rectangle;
    bool remoteVisible;
    IntPtr dc, bitmap, previous;
    internal Frame(Rectangle bounds, bool visible, float dpiScale) {
      remoteVisible=visible;rectangle = bounds; AutoScaleMode=AutoScaleMode.None;FormBorderStyle = FormBorderStyle.None;
      ShowInTaskbar = false; TopMost = true; StartPosition = FormStartPosition.Manual;
      Bounds=bounds;
      using (var image = DrawGlow(bounds.Width, bounds.Height, dpiScale)) bitmap = image.GetHbitmap(Color.FromArgb(0));
      dc = Native.CreateCompatibleDC(IntPtr.Zero); previous = Native.SelectObject(dc, bitmap);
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
    internal void Present(byte alpha) {
      if (IsDisposed) return;
      var destination = new Native.Point(rectangle.X, rectangle.Y); var origin = new Native.Point(0,0);
      var size = new Native.Size(rectangle.Width,rectangle.Height);
      var blend = new Native.Blend { op=0, flags=0, alpha=alpha, format=1 };
      if (!Native.UpdateLayeredWindow(Handle, IntPtr.Zero, ref destination, ref size, dc, ref origin, 0, ref blend, 2)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Could not present takeover overlay");
      shown = alpha;
    }
    // Breathing changes the opacity only; the full-screen picture stays.
    byte shown = 255;
    internal void Fade(byte alpha) {
      if (IsDisposed || !IsHandleCreated || alpha == shown) return;
      var blend = new Native.Blend { op=0, flags=0, alpha=alpha, format=1 };
      if (!Native.UpdateLayeredOpacity(Handle, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0, ref blend, 2)) Present(alpha);
      shown = alpha;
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
      using (var g = Graphics.FromImage(image)) { g.Clear(Color.Transparent); DrawGlow(g, width, height, Scale(width, dpiScale)); }
      return image;
    }
    static void DrawGlow(Graphics g, int width, int height, float scale) {
      g.CompositingMode = CompositingMode.SourceCopy;
      int limit = Math.Min(width, height) / 2;
      for (int i = 0; i < limit; i++) {
        double d = (i + .5) / scale;
        double soft = .22 * Normal((10 - d) / 40), sharp = .55 * Normal((6 - d) / 14);
        double blue = sharp + soft * (1 - sharp), line = d < 2 ? .9 : 0;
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
    }
    internal static GraphicsPath Rounded(RectangleF r,float radius) {
      var p=new GraphicsPath(); float d=radius*2;
      p.AddArc(r.X,r.Y,d,d,180,90);p.AddArc(r.Right-d,r.Y,d,d,270,90);p.AddArc(r.Right-d,r.Bottom-d,d,d,0,90);p.AddArc(r.X,r.Bottom-d,d,d,90,90);p.CloseFigure();return p;
    }
    protected override void Dispose(bool disposing) {
      if (dc!=IntPtr.Zero) { Native.SelectObject(dc,previous); Native.DeleteObject(bitmap); Native.DeleteDC(dc); dc=IntPtr.Zero; }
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
    // CSS px, as in the preview: top 14, padding 8/20/8/16, a 1px border, an
    // 8px dot and a 10px gap, 15px bold text with 0.2px letter spacing.
    internal const float Top = 14f, PadY = 8f, PadLeft = 16f, PadRight = 20f, Dot = 8f, Gap = 10f, FontPx = 15f, Spacing = .2f;
    // In pixels: a bitmap made in this DPI-aware process takes the screen's
    // DPI, so a size in points would be scaled for DPI twice.
    // The preview drew the pill on a 1280-pixel-wide screen, so on a real
    // screen it grows with the screen's width: at least its CSS size (the
    // DPI scale), at most half again as large.
    internal static float ScreenScale(int screenWidth, float dpiScale) {
      float dpi = dpiScale > 0f ? dpiScale : 1f;
      return Math.Max(dpi, Math.Min(dpi * 1.5f, screenWidth / 1280f));
    }
    // Letters are drawn one at a time (for letter spacing). Grid fitting
    // moves each run up or down by what it holds: a lone "k" in Microsoft
    // YaHei UI Bold lands two pixels above the "e" beside it. Plain
    // anti-aliasing keeps every letter on one baseline, as a browser does.
    internal const TextRenderingHint Hinting = TextRenderingHint.AntiAlias;
    internal static Font NewFont(float scale) { return new Font("Microsoft YaHei UI", FontPx * scale, FontStyle.Bold, GraphicsUnit.Pixel); }
    // The shortcut is drawn in a keycap, followed by the localized stop label.
    internal const float HintFontPx = 13f, SepHeight = 14f, SepWidth = 1f, SepMargin = 2f;
    const float KeyHeight = 21f, KeyPad = 6f, KeyGap = 6f, KeyRadius = 4f;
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
          using (var brush = new SolidBrush(dark ? Color.FromArgb(185, 200, 244) : Color.FromArgb(83, 106, 191)))
            g.DrawString(hint.Text, hintFont, brush, new RectangleF(labelX, y, right - labelX + hintFont.Size, height), format);
        }
        right -= hintWidth;
      }
      var box = new RectangleF(left, baseline - Ascent(font), Math.Max(1f, right - left + 1), LineBox(font) + 2);
      using (var brush = new SolidBrush(dark ? Color.FromArgb(103, 153, 254) : Frame.BrandBlue))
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
    readonly DateTime shownAt = DateTime.UtcNow;
    readonly Font font, hintFont;
    bool remoteVisible, dark;
    IntPtr dc, bitmap, previous;
    internal PillWindow(Rectangle display, string text, StopLabel hint, string position, bool visible, float dpiScale, bool dark) {
      this.text = text; this.hint = hint; this.dark = dark; bottom = position == "bottom"; remoteVisible = visible;
      scale = Pill.ScreenScale(display.Width, dpiScale);
      font = Pill.NewFont(scale); hintFont = Pill.NewHintFont(scale);
      using (var probe = new Bitmap(1, 1)) using (var g = Graphics.FromImage(probe)) pillWidth = (int)Pill.Width(g, text, this.hint, font, hintFont, scale, display.Width - 48 * scale);
      pillHeight = (int)Pill.Height(font, scale);
      // From the screen edge to the pill's far side, so the slide never
      // reaches past this screen.
      int reach = (int)Math.Ceiling(Pill.Top * scale) + pillHeight + 2;
      AutoScaleMode = AutoScaleMode.None; FormBorderStyle = FormBorderStyle.None;
      ShowInTaskbar = false; TopMost = true; StartPosition = FormStartPosition.Manual;
      Bounds = new Rectangle(display.X + (display.Width - pillWidth) / 2 - 2, bottom ? display.Bottom - reach : display.Y, pillWidth + 4, reach);
      dc = Native.CreateCompatibleDC(IntPtr.Zero);
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var value = base.CreateParams; value.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x08000000; return value; }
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
    internal void Present(byte alpha, long clockMs) {
      if (IsDisposed) return;
      double age = (DateTime.UtcNow - shownAt).TotalMilliseconds;
      double slide = Math.Min(1, age / SlideMs), eased = 1 - Math.Pow(1 - slide, 4), fade = Math.Min(1, age / FadeMs);
      int dot = (int)Math.Round(DotSteps * (1 - .65 * (.5 - .5 * Math.Cos(2 * Math.PI * (clockMs % (long)PulseMs) / PulseMs))));
      byte shown = (byte)Math.Round(alpha * fade);
      string key = (slide >= 1 ? "rest" : eased.ToString("R")) + "|" + dot;
      if (key == drawn && shown == presented && bitmap != IntPtr.Zero) return;
      if (key != drawn || bitmap == IntPtr.Zero) using (var image = Draw(eased, dot / (float)DotSteps, slide >= 1)) {
        IntPtr next = image.GetHbitmap(Color.FromArgb(0));
        IntPtr selected = Native.SelectObject(dc, next);
        if (bitmap == IntPtr.Zero) previous = selected; else Native.DeleteObject(bitmap);
        bitmap = next; drawn = key;
      }
      presented = shown;
      var destination = new Native.Point(Left, Top); var origin = new Native.Point(0, 0); var size = new Native.Size(Width, Height);
      var blend = new Native.Blend { op = 0, flags = 0, alpha = shown, format = 1 };
      if (!Native.UpdateLayeredWindow(Handle, IntPtr.Zero, ref destination, ref size, dc, ref origin, 0, ref blend, 2)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Could not present takeover banner");
    }
    Bitmap Draw(double eased, float dot, bool resting) {
      float rest = bottom ? Height - Pill.Top * scale - pillHeight : Pill.Top * scale;
      float hidden = bottom ? Height + 2 : -pillHeight - 2, y = (float)(hidden + (rest - hidden) * eased);
      var image = new Bitmap(Width, Height, PixelFormat.Format32bppPArgb);
      using (var g = Graphics.FromImage(image)) {
        g.Clear(Color.Transparent); g.SmoothingMode = SmoothingMode.AntiAlias; g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        if (!resting) { Pill.Draw(g, text, hint, font, hintFont, 2, y, pillWidth, scale, dot, dark); return image; }
        if (still == null) {
          still = new Bitmap(Width, Height, PixelFormat.Format32bppPArgb);
          using (var s = Graphics.FromImage(still)) {
            s.Clear(Color.Transparent); s.SmoothingMode = SmoothingMode.AntiAlias; s.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
            Pill.Draw(s, text, hint, font, hintFont, 2, rest, pillWidth, scale, 0f, dark);
          }
        }
        g.CompositingMode = CompositingMode.SourceCopy; g.DrawImageUnscaled(still, 0, 0);
        g.CompositingMode = CompositingMode.SourceOver; Pill.DrawDot(g, font, 2, rest, scale, dot);
      }
      return image;
    }
    protected override void Dispose(bool disposing) {
      if (dc != IntPtr.Zero) { if (bitmap != IntPtr.Zero) { Native.SelectObject(dc, previous); Native.DeleteObject(bitmap); } Native.DeleteDC(dc); dc = IntPtr.Zero; }
      if (disposing) { font.Dispose(); hintFont.Dispose(); if (still != null) { still.Dispose(); still = null; } }
      base.Dispose(disposing);
    }
  }
}
