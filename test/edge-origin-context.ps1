param([ValidateSet('standard','elevated')][string]$Kind,[string]$ExpectedSid,[int]$ExpectedSession)
$stage = 'identity'
$ErrorActionPreference = 'Stop'
function Save-Facts($key,$v) { [IO.File]::WriteAllText("$PSScriptRoot\$key.json",($v | ConvertTo-Json -Depth 4 -Compress)) }
try {
    Save-Facts 'started' @{role=$Kind}
    $self = [Security.Principal.WindowsIdentity]::GetCurrent()
    $same = $self.User.Value -ceq $ExpectedSid -and (Get-Process -Id $PID).SessionId -eq $ExpectedSession -and $ExpectedSession -gt 0
    if (!$same) {throw 'Unexpected identity'}
    $profileDir = [Environment]::GetFolderPath('UserProfile')
    $appLocal = [Environment]::GetFolderPath('LocalApplicationData')
    $userName = $self.Name.Split('\')[-1]
    $validProfile = ($userName -match '^WcuLab[0-9a-f]{10}$' -and (Split-Path -Leaf $profileDir) -eq $userName -and $appLocal.StartsWith($profileDir+'\',[StringComparison]::OrdinalIgnoreCase))
    if (!$validProfile) {throw 'Invalid profile'}
    $env:USERPROFILE=$profileDir
    $env:LOCALAPPDATA=$appLocal
    $env:APPDATA=[Environment]::GetFolderPath('ApplicationData')
    $env:TEMP=$env:TMP=Join-Path $appLocal 'Temp'
    if (!(Test-Path -LiteralPath $env:TEMP)) {New-Item -ItemType Directory -Path $env:TEMP | Out-Null}
    $stage = 'token'
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class ContextInfo {
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool GetTokenInformation(IntPtr token, int field, out int value, int size, out int needed);
    public static int Value(int field) {
        using (WindowsIdentity current = WindowsIdentity.GetCurrent()) {
            int value, needed;
            if (!GetTokenInformation(current.Token, field, out value, 4, out needed)) throw new System.ComponentModel.Win32Exception();
            return value;
        }
    }
}
'@
    $il=0
    whoami.exe /groups /fo csv /nh | ForEach-Object {if ($_ -match 'S-1-16-(\d+)') {$il=[int]$Matches[1]}}
    $type=[ContextInfo]::Value(18)
    $elevated=[ContextInfo]::Value(20)
    $facts=@{type=$type; elevated=$elevated; il=$il; same=$same; profile=$validProfile}
    Save-Facts $Kind $facts
    if ($Kind -eq 'standard' -and ($type -ne 3 -or $elevated -ne 0 -or $il -ne 8192)) {throw 'Expected medium'}
    if ($Kind -eq 'elevated' -and ($type -ne 2 -or $elevated -ne 1 -or $il -ne 12288)) {throw 'Expected high'}
    $stage='set-up-electron'
    $env:ELECTRON_RUN_AS_NODE='1'
    $env:RUNNER_TEMP = $PSScriptRoot
    $env:FIXTURE_DESKTOP = Join-Path $PSScriptRoot 'desktop\DeepSeek Harness.exe'
    $env:FIXTURE_ROLE = $Kind
    $env:FIXTURE_PS=Join-Path $PSHOME 'pwsh.exe'
    $env:USERNAME = $userName
    $env:HOMEDRIVE = $profileDir.Substring(0,2)
    $env:HOMEPATH = $profileDir.Substring(2)
    Set-Location -LiteralPath $PSScriptRoot
    $stage='edge-launch'
    $variants=if($Kind -eq 'elevated'){@('limited','marked')}else{@('limited')}
    $pass=$true
    foreach ($mode in $variants) {
        $env:FIXTURE=$mode
        $start = [System.Diagnostics.ProcessStartInfo]::new()
        $start.FileName=$env:FIXTURE_DESKTOP
        $start.Arguments=if($mode -eq 'marked'){'--expose-internals test\edge-origin-check.mjs'}else{'--expose-internals test\edge-account-mcp.mjs'}
        $start.WorkingDirectory=$PSScriptRoot
        $start.UseShellExecute=$false
        $start.CreateNoWindow=$true
        $start.RedirectStandardError=$true
        $start.RedirectStandardOutput=$true
        $client=[System.Diagnostics.Process]::Start($start)
        $errTask=$client.StandardError.ReadToEndAsync()
        $outTask=$client.StandardOutput.ReadToEndAsync()
        $done=$client.WaitForExit(218000)
        $status=if($done){$client.ExitCode}else{'timeout'}
        $raw=if($errTask.Wait(1000)){[string]$errTask.Result}else{''}
        $codes=[regex]::Matches($raw,'\bE[A-Z_]{3,30}\b|\b(?:Type|Range|Syntax|Assertion|Aggregate)Error\b|edge-account-mcp\.mjs:\d+|mcp-test-client\.mjs:\d+') | ForEach-Object {$_.Value} | Select-Object -First 6
        $rc = @{mode=$mode; finished=$done; processCode=$status; exceptions=@($codes)}
        [IO.File]::AppendAllText("$PSScriptRoot\checks-$Kind.jsonl",($rc|ConvertTo-Json -Compress)+[Environment]::NewLine)
        if (!$done -or $status -ne 0) {$pass=$false}
        if (!$done) {throw 'Bounded test timed out'}
    }
    if ($Kind -eq 'elevated') {if (!$pass) {throw 'High-context MCP test failed'}; exit 0}
    $stage = 'standard-uac'
    $exe = Join-Path $PSHOME 'pwsh.exe'
    $high=Start-Process -FilePath $exe -Verb RunAs -WindowStyle Hidden -WorkingDirectory $PSScriptRoot -PassThru -ArgumentList @('-NoProfile','-NonInteractive','-File',$PSCommandPath,'elevated',$ExpectedSid,$ExpectedSession)
    if (!$high.WaitForExit(680000) -or $high.ExitCode -ne 0) {exit 2}
    if (!$pass) {throw 'Ordinary-context MCP test failed'}
    exit 0
} catch {
    Save-Facts 'result' @{kind=$Kind; stage=$stage; type=$_.Exception.GetType().Name; native=$_.Exception.NativeErrorCode; line=$_.InvocationInfo.ScriptLineNumber}
    exit 1
}
