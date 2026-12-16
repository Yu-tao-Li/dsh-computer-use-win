# Owner: creates the hidden desktop and the job that ends its programs, and
# holds both until its standard input closes. Worker: starts one program on
# that desktop inside the job and relays its standard streams: the MCP server
# (-EntryPath, a whole server on the hidden desktop) or the UI Automation
# backend (-BackendScript, which the server on the user's desktop uses for the
# windows there).
[CmdletBinding(DefaultParameterSetName='Worker')]
param(
  [Parameter(Mandatory)][ValidatePattern('^Wincu-[0-9a-f]{32}$')][string]$DesktopName,
  [Parameter(Mandatory,ParameterSetName='Owner')][switch]$Own,
  [Parameter(Mandatory,ParameterSetName='Inspect')][switch]$Inspect,
  [Parameter(ParameterSetName='Inspect')][switch]$GentleClose,
  [Parameter(ParameterSetName='Inspect')][ValidateRange(0,2000)][int]$GentleWaitMs = 1500,
  [Parameter(Mandatory,ParameterSetName='Worker')][Parameter(Mandatory,ParameterSetName='Backend')][string]$Executable,
  [Parameter(Mandatory,ParameterSetName='Worker')][string]$EntryPath,
  [Parameter(Mandatory,ParameterSetName='Backend')][ValidatePattern('\\windows-uia\.ps1$')][string]$BackendScript
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

try {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class WincuBgWindowInfo {
    public long Hwnd;
    public uint ProcessId;
    public string ProcessName;
    public string Title;
    public string ClassName;
    public bool Enabled;
    public long OwnerHwnd;
    public bool IsDialog;
    public bool UnsavedHint;
    public string UnsavedReason;
}

public sealed class WincuBgInspectionReport {
    public string Desktop;
    public int WindowCount;
    public bool HasVisibleWindows;
    public bool MayHaveUnsavedChanges;
    public int UnsavedWindowCount;
    public int ModalDialogCount;
    public bool GentleCloseAttempted;
    public bool StillOpenAfterGentleClose;
    public int ClosedWindowCount;
    public int WaitBudgetMs;
    public int ElapsedWaitMs;
    public int TerminatedByJobCount;
    public string Summary;
    public string Timestamp;
    public List<WincuBgWindowInfo> Windows = new List<WincuBgWindowInfo>();
}

public static class WincuBackgroundDesktop {
    private const uint STARTF_USESHOWWINDOW = 0x00000001;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const ushort SW_HIDE = 0;
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint DESKTOP_READOBJECTS = 0x0001;
    private const uint DESKTOP_ENUMERATE = 0x0040;
    private const uint GW_OWNER = 4;
    private const uint WM_CLOSE = 0x0010;
    private const uint WM_GETTEXT = 0x000D;
    private const uint SMTO_BLOCK = 0x0001;
    private const uint SMTO_ABORTIFHUNG = 0x0002;

    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct StartupInfo {
        public int Size;
        public string Reserved, Desktop, Title;
        public uint X,Y,Width,Height,Columns,Rows,Fill,Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedData, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters {
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateDesktop(string name, string device, IntPtr devMode, uint flags, uint access, IntPtr security);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr OpenDesktop(string name, uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", SetLastError=true)]
    static extern bool EnumDesktopWindows(IntPtr desktop, EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder className, int maxCount);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg, UIntPtr wParam, StringBuilder lParam, uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcess(string app, StringBuilder args, IntPtr processAttrs, IntPtr threadAttrs,
        bool inherit, uint flags, IntPtr env, string directory, ref StartupInfo info, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr handle, IntPtr targetProcess,
        out IntPtr copy, uint desiredAccess, bool inherit, uint options);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int stream);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits info, uint size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static Win32Exception Error(string operation) {
        int code = Marshal.GetLastWin32Error();
        return new Win32Exception(code, operation + ": " + new Win32Exception(code).Message);
    }
    static IntPtr InheritStream(int stream) {
        IntPtr raw = GetStdHandle(stream);
        if (raw == IntPtr.Zero || raw == new IntPtr(-1)) return IntPtr.Zero;
        IntPtr current = GetCurrentProcess();
        IntPtr copy;
        if (!DuplicateHandle(current, raw, current, out copy, 0, true, 2))
            throw Error("Could not connect the worker's standard stream");
        return copy;
    }
    static void Close(IntPtr handle) {
        if (handle != IntPtr.Zero && handle != new IntPtr(-1)) CloseHandle(handle);
    }
    static string ReadWindowText(IntPtr hwnd) {
        var sb = new StringBuilder(512);
        UIntPtr written;
        if (SendMessageTimeoutW(hwnd, WM_GETTEXT, new UIntPtr((uint)sb.Capacity), sb, SMTO_BLOCK | SMTO_ABORTIFHUNG, 200u, out written) == IntPtr.Zero) {
            return string.Empty;
        }
        return sb.ToString();
    }
    static void TryRemoveStaleStateFile(string deadDesktopName) {
        if (string.IsNullOrWhiteSpace(deadDesktopName)) return;
        string stateFile = Environment.GetEnvironmentVariable("WCU_BACKGROUND_FILE");
        if (string.IsNullOrWhiteSpace(stateFile)) return;
        try {
            if (!File.Exists(stateFile)) return;
            if ((File.GetAttributes(stateFile) & FileAttributes.ReparsePoint) != 0) return;
            string raw = File.ReadAllText(stateFile, Encoding.UTF8);
            if (raw.IndexOf(deadDesktopName, StringComparison.Ordinal) >= 0) {
                File.Delete(stateFile);
            }
        } catch {}
    }
    static string ReadClassName(IntPtr hwnd) {
        var sb = new StringBuilder(128);
        GetClassName(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }
    static string SafeProcessName(uint pid) {
        try { using (var p = Process.GetProcessById((int)pid)) { return p.ProcessName; } }
        catch { return string.Empty; }
    }
    static bool HasDirtyTitleIndicator(string title) {
        if (string.IsNullOrWhiteSpace(title)) return false;
        string trimmed = title.Trim();
        if (trimmed.StartsWith("*") || trimmed.EndsWith("*") ||
            trimmed.StartsWith("\u25cf") || trimmed.StartsWith("\u2022") ||
            trimmed.Contains("* -") || trimmed.Contains("- *")) {
            return true;
        }
        string lower = trimmed.ToLowerInvariant();
        if (lower.Contains("unsaved") || lower.Contains("[modified]") || lower.Contains("(modified)") ||
            lower.Contains("save changes") || lower.Contains("do you want to save") ||
            trimmed.Contains("\u672a\u4fdd\u5b58") || trimmed.Contains("\u4fdd\u5b58\u66f4\u6539") ||
            trimmed.Contains("\u662f\u5426\u4fdd\u5b58")) {
            return true;
        }
        return false;
    }
    public static WincuBgInspectionReport InspectDesktopHandle(IntPtr desktop, string name) {
        var report = new WincuBgInspectionReport { Desktop = name ?? string.Empty };
        var raw = new List<WincuBgWindowInfo>();
        uint selfPid = (uint)Process.GetCurrentProcess().Id;
        EnumDesktopWindows(desktop, (hwnd, lParam) => {
            if (!IsWindowVisible(hwnd)) return true;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid == 0 || pid == selfPid) return true;
            string title = ReadWindowText(hwnd);
            string className = ReadClassName(hwnd);
            IntPtr owner = GetWindow(hwnd, GW_OWNER);
            bool isDialog = string.Equals(className, "#32770", StringComparison.OrdinalIgnoreCase) || owner != IntPtr.Zero;
            if (string.IsNullOrWhiteSpace(title) && !isDialog) return true;
            raw.Add(new WincuBgWindowInfo {
                Hwnd = hwnd.ToInt64(),
                ProcessId = pid,
                ProcessName = SafeProcessName(pid),
                Title = title,
                ClassName = className,
                Enabled = IsWindowEnabled(hwnd),
                OwnerHwnd = owner.ToInt64(),
                IsDialog = isDialog,
            });
            return true;
        }, IntPtr.Zero);

        foreach (var w in raw) {
            bool modalBlocked = false;
            if (!w.Enabled) {
                foreach (var other in raw) {
                    if (other.Hwnd != w.Hwnd && other.ProcessId == w.ProcessId && (other.OwnerHwnd == w.Hwnd || other.IsDialog)) {
                        modalBlocked = true;
                        break;
                    }
                }
            }
            if (modalBlocked) {
                w.UnsavedHint = true;
                w.UnsavedReason = "modal-blocked-owner";
            } else if (w.IsDialog) {
                w.UnsavedHint = true;
                w.UnsavedReason = "modal-dialog";
            } else if (HasDirtyTitleIndicator(w.Title)) {
                w.UnsavedHint = true;
                w.UnsavedReason = "dirty-title-indicator";
            }
            if (w.IsDialog) report.ModalDialogCount++;
            if (w.UnsavedHint) report.UnsavedWindowCount++;
        }
        report.Windows = raw;
        report.WindowCount = raw.Count;
        report.HasVisibleWindows = raw.Count > 0;
        report.MayHaveUnsavedChanges = report.UnsavedWindowCount > 0 || report.ModalDialogCount > 0;
        report.TerminatedByJobCount = report.WindowCount;
        report.Timestamp = DateTime.UtcNow.ToString("o");
        report.Summary = BuildReportSummary(report, report.WindowCount);
        return report;
    }
    static string BuildReportSummary(WincuBgInspectionReport r, int initialWindowCount) {
        if (!r.HasVisibleWindows) {
            if (r.GentleCloseAttempted && initialWindowCount > 0) {
                return "All " + initialWindowCount + " visible window(s) closed gracefully within " + r.ElapsedWaitMs + "ms.";
            }
            return "No visible windows on background desktop; exited immediately.";
        }
        var items = new List<string>();
        int limit = Math.Min(r.Windows.Count, 5);
        for (int i = 0; i < limit; i++) {
            var w = r.Windows[i];
            string label = string.IsNullOrWhiteSpace(w.Title)
                ? (string.IsNullOrEmpty(w.ProcessName) ? ("hwnd:" + w.Hwnd) : w.ProcessName)
                : w.Title;
            if (!string.IsNullOrEmpty(w.UnsavedReason)) {
                label = label + " (" + w.UnsavedReason + ")";
            }
            items.Add(label);
        }
        if (r.Windows.Count > limit) {
            items.Add("+" + (r.Windows.Count - limit) + " more");
        }
        if (r.GentleCloseAttempted) {
            return r.WindowCount + " window(s) remained open after " + r.ElapsedWaitMs + "ms gentle close (" +
                r.UnsavedWindowCount + " with unsaved/modal hints): " + string.Join("; ", items.ToArray());
        }
        return r.WindowCount + " visible window(s) detected (" + r.UnsavedWindowCount +
            " with unsaved/modal hints): " + string.Join("; ", items.ToArray());
    }
    public static WincuBgInspectionReport GentleCloseAndInspect(IntPtr desktop, string name, int waitMs) {
        int clampedWait = Math.Max(0, Math.Min(waitMs, 2000));
        var startedAt = DateTime.UtcNow;
        var hardDeadline = startedAt.AddMilliseconds(Math.Max(clampedWait, 250) + 400);
        var before = InspectDesktopHandle(desktop, name);
        before.WaitBudgetMs = clampedWait;
        before.ElapsedWaitMs = 0;
        if (!before.HasVisibleWindows) {
            before.TerminatedByJobCount = 0;
            before.Summary = "No visible windows on background desktop; exited immediately.";
            before.Timestamp = DateTime.UtcNow.ToString("o");
            return before;
        }
        var targets = new List<IntPtr>();
        foreach (var w in before.Windows) {
            if (!w.IsDialog) targets.Add(new IntPtr(w.Hwnd));
        }
        if (targets.Count == 0) {
            foreach (var w in before.Windows) targets.Add(new IntPtr(w.Hwnd));
        }
        foreach (var hwnd in targets) {
            try { PostMessage(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero); } catch {}
        }
        var deadline = DateTime.UtcNow.AddMilliseconds(clampedWait);
        if (deadline > hardDeadline) deadline = hardDeadline;
        WincuBgInspectionReport after = InspectDesktopHandle(desktop, name);
        while (after.HasVisibleWindows && DateTime.UtcNow < deadline) {
            Thread.Sleep(25);
            after = InspectDesktopHandle(desktop, name);
        }
        int elapsedMs = (int)Math.Max(0, Math.Round((DateTime.UtcNow - startedAt).TotalMilliseconds));
        after.GentleCloseAttempted = true;
        after.StillOpenAfterGentleClose = after.HasVisibleWindows;
        after.ClosedWindowCount = Math.Max(0, before.WindowCount - after.WindowCount);
        after.WaitBudgetMs = clampedWait;
        after.ElapsedWaitMs = elapsedMs;
        after.TerminatedByJobCount = after.WindowCount;
        if (after.HasVisibleWindows) {
            after.MayHaveUnsavedChanges = true;
            foreach (var w in after.Windows) {
                if (!w.UnsavedHint) {
                    w.UnsavedHint = true;
                    w.UnsavedReason = "close-vetoed";
                    after.UnsavedWindowCount++;
                }
            }
        }
        after.Timestamp = DateTime.UtcNow.ToString("o");
        after.Summary = BuildReportSummary(after, before.WindowCount);
        return after;
    }
    public static WincuBgInspectionReport InspectDesktopByName(string name, bool gentleClose, int waitMs) {
        IntPtr desktop = OpenDesktop(name, 0, false, DESKTOP_READOBJECTS | DESKTOP_ENUMERATE);
        if (desktop == IntPtr.Zero) throw Error("Could not open the background desktop for inspection");
        try {
            return gentleClose ? GentleCloseAndInspect(desktop, name, waitMs) : InspectDesktopHandle(desktop, name);
        } finally {
            CloseDesktop(desktop);
        }
    }
    static string EscapeJson(string s) {
        if (s == null) return "null";
        var sb = new StringBuilder(s.Length + 2);
        sb.Append('"');
        foreach (char c in s) {
            switch (c) {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }
    public static string ReportToJson(WincuBgInspectionReport r) {
        var sb = new StringBuilder(256);
        sb.Append("{\"desktop\":").Append(EscapeJson(r.Desktop));
        sb.Append(",\"windowCount\":").Append(r.WindowCount);
        sb.Append(",\"hasVisibleWindows\":").Append(r.HasVisibleWindows ? "true" : "false");
        sb.Append(",\"mayHaveUnsavedChanges\":").Append(r.MayHaveUnsavedChanges ? "true" : "false");
        sb.Append(",\"unsavedWindowCount\":").Append(r.UnsavedWindowCount);
        sb.Append(",\"modalDialogCount\":").Append(r.ModalDialogCount);
        sb.Append(",\"gentleCloseAttempted\":").Append(r.GentleCloseAttempted ? "true" : "false");
        sb.Append(",\"stillOpenAfterGentleClose\":").Append(r.StillOpenAfterGentleClose ? "true" : "false");
        sb.Append(",\"closedWindowCount\":").Append(r.ClosedWindowCount);
        sb.Append(",\"waitBudgetMs\":").Append(r.WaitBudgetMs);
        sb.Append(",\"elapsedWaitMs\":").Append(r.ElapsedWaitMs);
        sb.Append(",\"terminatedByJobCount\":").Append(r.TerminatedByJobCount);
        sb.Append(",\"summary\":").Append(EscapeJson(r.Summary));
        sb.Append(",\"timestamp\":").Append(EscapeJson(r.Timestamp));
        sb.Append(",\"unsavedWindows\":[");
        bool firstUnsaved = true;
        for (int i = 0; i < r.Windows.Count; i++) {
            var w = r.Windows[i];
            if (!w.UnsavedHint && !w.IsDialog) continue;
            if (!firstUnsaved) sb.Append(',');
            firstUnsaved = false;
            sb.Append("{\"hwnd\":").Append(w.Hwnd);
            sb.Append(",\"processId\":").Append(w.ProcessId);
            sb.Append(",\"processName\":").Append(EscapeJson(w.ProcessName));
            sb.Append(",\"title\":").Append(EscapeJson(w.Title));
            sb.Append(",\"reason\":").Append(EscapeJson(w.UnsavedReason));
            sb.Append('}');
        }
        sb.Append("],\"windows\":[");
        for (int i = 0; i < r.Windows.Count; i++) {
            var w = r.Windows[i];
            if (i > 0) sb.Append(',');
            sb.Append("{\"hwnd\":").Append(w.Hwnd);
            sb.Append(",\"processId\":").Append(w.ProcessId);
            sb.Append(",\"processName\":").Append(EscapeJson(w.ProcessName));
            sb.Append(",\"title\":").Append(EscapeJson(w.Title));
            sb.Append(",\"className\":").Append(EscapeJson(w.ClassName));
            sb.Append(",\"enabled\":").Append(w.Enabled ? "true" : "false");
            sb.Append(",\"ownerHwnd\":").Append(w.OwnerHwnd);
            sb.Append(",\"isDialog\":").Append(w.IsDialog ? "true" : "false");
            sb.Append(",\"unsavedHint\":").Append(w.UnsavedHint ? "true" : "false");
            sb.Append(",\"unsavedReason\":").Append(EscapeJson(w.UnsavedReason));
            sb.Append('}');
        }
        sb.Append("]}");
        return sb.ToString();
    }
    static void WriteShutdownReport(WincuBgInspectionReport report) {
        string reportPath = Environment.GetEnvironmentVariable("WCU_BG_SHUTDOWN_REPORT_FILE");
        if (string.IsNullOrWhiteSpace(reportPath)) return;
        string json = ReportToJson(report);
        var enc = new UTF8Encoding(false);
        try {
            string parent = Path.GetDirectoryName(reportPath);
            if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent)) Directory.CreateDirectory(parent);
            string tmp = reportPath + ".bg-tmp";
            File.WriteAllText(tmp, json, enc);
            if (File.Exists(reportPath)) File.Replace(tmp, reportPath, null);
            else File.Move(tmp, reportPath);
        } catch {
            try { File.WriteAllText(reportPath, json, enc); } catch {}
        }
    }
    public static void Own(string name) {
        IntPtr desktop = CreateDesktop(name, null, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw Error("Could not create a Win32 desktop");
        IntPtr job = IntPtr.Zero;
        bool jobOwned = false;
        try {
            job = CreateJobObject(IntPtr.Zero, name);
            if (job == IntPtr.Zero) throw Error("Could not create the background job");
            if (Marshal.GetLastWin32Error()==183) throw new InvalidOperationException("Background job already exists");
            var limits = new JobLimits { Basic=new BasicLimits { Flags=0x2000 } };
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(JobLimits))))
                throw Error("Could not set up background process cleanup");
            jobOwned = true;
            Console.WriteLine(name);
            Console.Out.Flush();
            // The adapter holds this pipe across MCP reconnects. EOF also
            // releases the job if the DSH host terminates unexpectedly.
            string line;
            while ((line = Console.In.ReadLine()) != null) {
                if (string.Equals(line.Trim(), "INSPECT", StringComparison.OrdinalIgnoreCase)) {
                    Console.WriteLine(ReportToJson(InspectDesktopHandle(desktop, name)));
                    Console.Out.Flush();
                }
            }
        } finally {
            if (jobOwned) {
                try {
                    int waitMs = 1500;
                    string waitEnv = Environment.GetEnvironmentVariable("WCU_BG_GENTLE_CLOSE_MS");
                    int parsedWait;
                    if (!string.IsNullOrEmpty(waitEnv) && int.TryParse(waitEnv, out parsedWait)) {
                        waitMs = Math.Max(0, Math.Min(parsedWait, 2000));
                    }
                    WincuBgInspectionReport report = waitMs > 0
                        ? GentleCloseAndInspect(desktop, name, waitMs)
                        : InspectDesktopHandle(desktop, name);
                    if (waitMs == 0) {
                        report.WaitBudgetMs = 0;
                        report.ElapsedWaitMs = 0;
                    }
                    WriteShutdownReport(report);
                } catch {}
            }
            Close(job);
            CloseDesktop(desktop);
        }
    }
    public static int Run(string name, string executable, string commandLine, string directory) {
        var process = new ProcessInfo();
        var startup = new StartupInfo {
            Size = Marshal.SizeOf(typeof(StartupInfo)),
            Desktop = "winsta0\\" + name,
            Flags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW,
            Show = SW_HIDE
        };
        IntPtr job = OpenJobObject(1, false, name);
        if (job == IntPtr.Zero) {
            TryRemoveStaleStateFile(name);
            throw Error("WCU_BACKGROUND_DESKTOP_STALE_OWNER: The background desktop owner is unavailable");
        }
        bool started = false;
        try {
            startup.Input=InheritStream(-10);
            startup.Output=InheritStream(-11);
            startup.Error=InheritStream(-12);
            var args = new StringBuilder(commandLine);
            if (!CreateProcess(executable, args, IntPtr.Zero, IntPtr.Zero, true, CREATE_NO_WINDOW | CREATE_SUSPENDED,
                    IntPtr.Zero, directory, ref startup, out process))
                throw Error("Could not start Wincu in the background desktop");
            if (!AssignProcessToJobObject(job, process.Process) || ResumeThread(process.Thread)==uint.MaxValue)
                throw Error("Could not start the background process safely");
            started = true;
            Close(job);
            job = IntPtr.Zero;
            uint code;
            if (WaitForSingleObject(process.Process, uint.MaxValue)!=0 || !GetExitCodeProcess(process.Process, out code))
                throw Error("Could not wait for the background process");
            return unchecked((int)code);
        } finally {
            if (!started && process.Process!=IntPtr.Zero) TerminateProcess(process.Process, 1);
            Close(startup.Input); Close(startup.Output); Close(startup.Error);
            Close(job); Close(process.Thread); Close(process.Process);
        }
    }
}
'@
  if ($Own) {
    [WincuBackgroundDesktop]::Own($DesktopName)
    exit 0
  }
  if ($Inspect) {
    $report = [WincuBackgroundDesktop]::InspectDesktopByName($DesktopName, [bool]$GentleClose, $GentleWaitMs)
    [Console]::WriteLine([WincuBackgroundDesktop]::ReportToJson($report))
    exit 0
  }
  # A bare program name (WINDOWS_CU_POWERSHELL=powershell.exe) is looked up on PATH.
  $Executable = if ([IO.Path]::IsPathRooted($Executable)) { (Get-Item -LiteralPath $Executable).FullName }
    else { (Get-Command -Name $Executable -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
  $commandLine = if ($PSCmdlet.ParameterSetName -eq 'Backend') {
    '"' + $Executable + '" -NoLogo -NoProfile -NonInteractive -Sta -ExecutionPolicy Bypass -File "' + (Get-Item -LiteralPath $BackendScript).FullName + '" -Persistent'
  } else { '"' + $Executable + '" "' + (Get-Item -LiteralPath $EntryPath).FullName + '"' }
  $env:WCU_BACKGROUND_DESKTOP = '1'
  exit ([WincuBackgroundDesktop]::Run($DesktopName,$Executable,$commandLine,[IO.Directory]::GetCurrentDirectory()))
} catch {
  [Console]::Error.WriteLine('WCU_BACKGROUND_DESKTOP_START_FAILED: ' + $_.Exception.Message)
  exit 1
}
