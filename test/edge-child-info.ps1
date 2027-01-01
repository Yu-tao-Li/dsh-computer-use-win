param([int]$BrowserPid,[string]$TestRoot)
$ErrorActionPreference = 'Stop'
$owned = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $BrowserPid)
if (!$owned -or $owned.Name -ne 'msedge.exe' -or !$owned.CommandLine.Contains($TestRoot)) { throw 'Not the test profile Edge PID' }
if (!$owned.CommandLine.Contains('--remote-debugging-pipe') -or $owned.CommandLine -match '--remote-debugging-port|--no-sandbox|--do-not-de-elevate') {throw 'Wrong transport or startup flags'}
$declared = $owned.CommandLine.Contains('--enable-automation')
$other = $owned.CommandLine.Contains('--remote-debugging-io-pipes=')
$headless = $owned.CommandLine.Contains('--headless')
Add-Type @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class BrowserContext {
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr handle);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool GetTokenInformation(IntPtr token,int kind, IntPtr buffer,int length,out int count);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static int Read(IntPtr tok,int key) {
    int size; var data = Marshal.AllocHGlobal(128);
    try {
      if (!GetTokenInformation(tok,key,data,key==25?128:4,out size)) throw new Win32Exception();
      if(key==25){ string label=new SecurityIdentifier(Marshal.ReadIntPtr(data)).Value; return Int32.Parse(label.Substring(label.LastIndexOf('-')+1)); }
      if(key==21 && size==1) return Marshal.ReadByte(data);
      return Marshal.ReadInt32(data);
    } finally { Marshal.FreeHGlobal(data); }
  }
  public static int[] ForTest(int pid) {
    using(var p = System.Diagnostics.Process.GetProcessById(pid))
    using(var me = WindowsIdentity.GetCurrent()) {
      IntPtr token;
      if (!OpenProcessToken(p.Handle,8,out token)) throw new Win32Exception();
      try {
        using(var child = new WindowsIdentity(token)) {
          if(!child.User.Equals(me.User)||Read(token,12)!=Read(me.Token,12)) throw new Exception("Not the same account and login session");
          return new [] {Read(token,18), Read(token,20), Read(token,25), Read(token,26), child.Groups.Contains(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid,null))?1:0, Read(token,21), Read(token,8), child.User.Equals(child.Owner)?1:0};
        }
      } finally {CloseHandle(token);}
    }
  }
}
'@
$values = [BrowserContext]::ForTest($BrowserPid)

# Inspect only the isolated browser that belongs to the test profile.
$bar='none'
$visible=$false
if (!$headless) {
  $handle=(Get-Process -Id $BrowserPid).MainWindowHandle
  if ($handle -ne [IntPtr]::Zero) {
    $visible=$true
    $bar='unknown'
    try {
      Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
      $window=[Windows.Automation.AutomationElement]::FromHandle($handle)
      $all=$window.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)
      $bar=if($all.Count -ge 10){'absent'}else{'unknown'}
      foreach($e in $all) {
        if($e.Current.Name -match 'automated test|controlled by automated|automated software|正在受到自动|自动测试软件'){$bar='present';break}
      }
    } catch {$bar='unknown'}
  }
}
$rendererCount=0
$lowCount=0
$failedQueries=0
foreach($candidate in @(Get-CimInstance Win32_Process -Filter ("Name='msedge.exe' and ParentProcessId="+$BrowserPid))) {
    if ($candidate.CommandLine -notmatch '--type=renderer\b') {continue}
    $rendererCount++
    if ($candidate.CommandLine -match '--no-sandbox\b') {throw 'Sandbox disabled'}
    try {
        $info=[BrowserContext]::ForTest([int]$candidate.ProcessId)
        if ($info[1] -eq 0 -and $info[2] -lt 8192 -and $info[3] -eq 0 -and $info[4] -eq 0) {$lowCount++}
    } catch { $failedQueries++ }
}

[pscustomobject]@{helper=[int]$owned.ParentProcessId;ownerMatches=($values[7] -eq 1);renderers=$rendererCount;low=$lowCount;queryErrors=$failedQueries;bar=$bar;window=$visible;type=$values[0];elevated=$values[1];il=$values[2];uiAccess=$values[3];sameUserSession=$true;admin=($values[4] -ne 0);restricted=($values[5] -ne 0);primary=($values[6] -eq 1);declared=$declared;twoHandles=$other;headless=$headless} | ConvertTo-Json -Compress
