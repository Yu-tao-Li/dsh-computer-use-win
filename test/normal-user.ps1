param(
  [Parameter(Mandatory=$true)][string]$Exe,
  [Parameter(Mandatory=$true)][string]$CommandLine,
  [int]$TimeoutMs = 120000
)
# Run a command as a normal user would: the SAFER "Normal User" level computed
# from this process's token keeps the same user (so the test's private TEMP stays
# readable) but makes Administrators deny-only and drops privileges such as
# creating symbolic links. Most people run DSH like that; CI runners and an
# elevated administrator do not. Hidden window, no input, environment inherited.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class WcuNormalUser {
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool SaferCreateLevel(uint scopeId, uint levelId, uint openFlags, out IntPtr levelHandle, IntPtr reserved);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool SaferComputeTokenFromLevel(IntPtr levelHandle, IntPtr inAccessToken, out IntPtr outAccessToken, uint flags, IntPtr reserved);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool SaferCloseLevel(IntPtr levelHandle);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct STARTUPINFO { public int cb; public string lpReserved; public string lpDesktop; public string lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessAsUser(IntPtr token, string application, string commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory, ref STARTUPINFO startup, out PROCESS_INFORMATION process);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr handle, uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static int Run(string application, string commandLine, int timeoutMs) {
    IntPtr level, token;
    // SAFER_SCOPEID_USER, SAFER_LEVELID_NORMALUSER, SAFER_LEVEL_OPEN
    if (!SaferCreateLevel(2, 0x20000, 1, out level, IntPtr.Zero)) throw new Win32Exception();
    try { if (!SaferComputeTokenFromLevel(level, IntPtr.Zero, out token, 0, IntPtr.Zero)) throw new Win32Exception(); }
    finally { SaferCloseLevel(level); }
    STARTUPINFO startup = new STARTUPINFO(); startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    PROCESS_INFORMATION process;
    try {
      // CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT; a null environment inherits this one.
      if (!CreateProcessAsUser(token, application, commandLine, IntPtr.Zero, IntPtr.Zero, false, 0x08000400, IntPtr.Zero, null, ref startup, out process)) throw new Win32Exception();
    } finally { CloseHandle(token); }
    try {
      if (WaitForSingleObject(process.hProcess, (uint)timeoutMs) != 0) { TerminateProcess(process.hProcess, 258); return 258; }
      uint code; GetExitCodeProcess(process.hProcess, out code);
      return (int)code;
    } finally { CloseHandle(process.hProcess); CloseHandle(process.hThread); }
  }
}
'@
exit ([WcuNormalUser]::Run($Exe, $CommandLine, $TimeoutMs))
