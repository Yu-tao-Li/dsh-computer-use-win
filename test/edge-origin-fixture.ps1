$ErrorActionPreference = 'Stop'
$policy = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
$os = Get-CimInstance Win32_OperatingSystem
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_EVENT_NAME -cne 'workflow_dispatch' -or
    $env:GITHUB_REPOSITORY -cne 'Yu-tao-Li/dsh-computer-use-win' -or $env:GITHUB_REF -cne 'refs/heads/ci/check-edge-result-order' -or
    $env:LAB_KIND -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or $env:RUNNER_ARCH -cne 'ARM64' -or
    $os.ProductType -ne 1 -or $os.Caption -notmatch 'Windows 11 ' -or
    $policy.EnableLUA -ne 1 -or $policy.ConsentPromptBehaviorAdmin -ne 0) { throw 'A matching disposable Windows 11 lab is required' }
Import-Module Microsoft.PowerShell.LocalAccounts -ErrorAction Stop
$exe = (Get-Command pwsh.exe -CommandType Application | Select-Object -First 1).Source
$name = 'WcuLab'+[Guid]::NewGuid().ToString('N').Substring(0,10)
$lab = Join-Path $env:SystemDrive ('\EdgeFixture-'+[Guid]::NewGuid().ToString('N'))
$bytes = New-Object byte[] 32
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$owned = $null
$stage = 'create'
try {
    $rng.GetBytes($bytes)
    $secret = ConvertTo-SecureString ([Convert]::ToBase64String($bytes)+'aA2!') -AsPlainText -Force
    $owned = New-LocalUser -Name $name -Password $secret -AccountExpires (Get-Date).AddHours(1) -Description 'Disposable Windows browser launch test'
    if (!$owned -or $owned.Name -cne $name -or $owned.SID.Value.EndsWith('-500')) { throw 'Fixture creation failed' }
    $stage = 'group'
    Add-LocalGroupMember -SID ([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')) -Member $owned
    $stage = 'stage'
    New-Item -ItemType Directory -Path $lab | Out-Null
    $acl = Get-Acl -LiteralPath $lab
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($s in @('S-1-5-18','S-1-5-32-544',$owned.SID.Value)) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($s),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    Set-Acl -LiteralPath $lab -AclObject $acl
    Copy-Item -LiteralPath "$PSScriptRoot\edge-origin-context.ps1" -Destination (Join-Path $lab 'edge-account-context.ps1')
    $stage = 'stage-runtime'
    $runtime=Join-Path $env:RUNNER_TEMP 'desktop runtime'
    Copy-Item -LiteralPath $runtime -Destination (Join-Path $lab 'desktop') -Recurse
    $stage = 'verify-origin'
    $npmRoot=Join-Path $env:RUNNER_TEMP 'edge-packed\from-npm\node_modules\dsh-computer-use-win'
    $clean=Join-Path $lab 'limited'
    $marked=Join-Path $lab 'marked'
    Copy-Item -LiteralPath $npmRoot -Destination $clean -Recurse
    Copy-Item -LiteralPath $npmRoot -Destination $marked -Recurse
    $baseline=Join-Path $clean 'scripts\windows-uia.ps1'
    $blocked=Join-Path $marked 'scripts\windows-uia.ps1'
    if (Get-Item -LiteralPath $baseline -Stream Zone.Identifier -ErrorAction SilentlyContinue) { throw 'Unexpected script marking after npm install' }
    Set-Content -LiteralPath $blocked -Stream Zone.Identifier -Value @('[ZoneTransfer]','ZoneId=3') -Encoding Ascii
    if ((Get-Content -LiteralPath $blocked -Stream Zone.Identifier) -notcontains 'ZoneId=3' -or
        (Get-FileHash -LiteralPath $baseline).Hash -cne (Get-FileHash -LiteralPath $blocked).Hash) { throw 'Invalid control' }
    Write-Host 'INSTALL npm=local-tarball sameContent=true controlZone=3'
    $tests = Join-Path $lab 'test'
    New-Item -ItemType Directory -Path $tests | Out-Null
    foreach ($f in @('mcp-test-client.mjs','edge-child-info.ps1','edge-origin-check.mjs')) {Copy-Item -LiteralPath (Join-Path $PSScriptRoot $f) -Destination $tests}
    $id = (Get-Process -Id $PID).SessionId
    $stage = 'launch'
    # Leave the new logon's environment to Windows, with no CI variables copied.
    $info = [System.Diagnostics.ProcessStartInfo]::new()
    $info.UseShellExecute=$false
    $info.UserName=$name
    $info.Domain=$env:COMPUTERNAME
    $info.Password=$secret
    $info.LoadUserProfile=$true
    Copy-Item -LiteralPath "$PSScriptRoot\edge-signed-mcp.mjs" -Destination (Join-Path $tests 'edge-account-mcp.mjs')
    $info.FileName=$exe
    $info.WorkingDirectory=$lab
    $info.CreateNoWindow=$true
    $info.WindowStyle='Hidden'
    $info.RedirectStandardError=$true
    $info.RedirectStandardOutput=$true
    $info.Arguments="-NonInteractive -NoProfile -File $lab\edge-account-context.ps1 standard $($owned.SID.Value) $id"
    $p=[System.Diagnostics.Process]::Start($info)
    $errResult = $p.StandardError.ReadToEndAsync()
    $outResult = $p.StandardOutput.ReadToEndAsync()
    $stage = 'observe'
    $done = $p.WaitForExit(925000)
    $status = if ($done) {$p.ExitCode} else {'no-exit'}
    $errors = if ($errResult.Wait(3000)) {[string]$errResult.Result} else {''}
    $codes = [regex]::Matches($errors,'[a-zA-Z.]+Exception\b|0x[0-9a-fA-F]{8}|(?:context|account)\.ps1:\d+|FullyQualifiedErrorId\s*:\s*[A-Za-z0-9]+') | ForEach-Object {$_.Value} | Select-Object -First 12
    Write-Host "LAB codes=$($codes -join ',')"
    $classes = @('running scripts is disabled','PSSecurityException','UnauthorizedAccessException','not recognized','denied','ParserError','bad image','unhandled exception','FileNotFoundException','UserProfile','profile','file or assembly','folder','user','PSReadLine','UnauthorizedAccess','AppData','Set-Location','Get-Content','null','Could not find','could not','CommandNotFound','Exception','path','invalid','missing') | Where-Object {$errors.Contains($_)}
    Write-Host "LAB fixtureExit=$status stderrLength=$($errors.Length) classifiers=$($classes -join ',')"
    foreach($kind in @('started','standard','elevated','result')) {
        $file = Join-Path $lab "$kind.json"
        if (Test-Path -LiteralPath $file) { Write-Host "LAB $kind $(Get-Content -LiteralPath $file -Raw)" }
    }
    foreach($kind in @('standard','elevated')) {
        $f = Join-Path $lab "checks-$kind.jsonl"
        if (Test-Path -LiteralPath $f) {Get-Content -LiteralPath $f -Encoding UTF8 | ForEach-Object {Write-Host "CHECK $kind $_"}}
    }
    if (Test-Path -LiteralPath "$lab\launch-phase.log") {Get-Content -LiteralPath "$lab\launch-phase.log" | ForEach-Object {Write-Host "LAB trial $_"}}
    if (!$done -or $p.ExitCode -ne 0) {throw 'Context check failed'}
    $checks = Get-Content -LiteralPath "$lab\checks-elevated.jsonl" -Encoding UTF8 | ForEach-Object {$_ | ConvertFrom-Json}
    $normal = Get-Content -LiteralPath "$lab\checks-standard.jsonl" -Encoding UTF8 | ForEach-Object {$_ | ConvertFrom-Json}
    if (@($checks | Where-Object {$_.marked -and $_.noLease}).Length -ne 2 -or 
        @($checks | Where-Object {$_.form -and $_.screenshot}).Length -ne 4 -or
        @($normal | Where-Object {$_.form -and $_.screenshot}).Length -ne 4 -or
        !($checks | Where-Object {$_.noExtraBrowsers -eq $true})) {throw 'Missing control evidence'}
    Write-Host 'PASS npm=8/8 marked-denied=2/2'
    Write-Host 'LAB matched same identity, session and profile across both contexts'
} catch {
    Write-Host "LAB failure stage=$stage type=$($_.Exception.GetType().Name) native=$($_.Exception.NativeErrorCode) hr=$($_.Exception.HResult) line=$($_.InvocationInfo.ScriptLineNumber)"
    throw 'Windows 11 laboratory did not complete'
} finally {
    [Array]::Clear($bytes,0,$bytes.Length)
    $rng.Dispose()
    if ($secret) { $secret.Dispose() }
    if ($owned) {
        Remove-LocalUser -SID $owned.SID -ErrorAction Stop
        if (Get-LocalUser -SID $owned.SID -ErrorAction SilentlyContinue) { throw 'Local fixture still present' }
        Write-Host 'CLEAN removed the temporary account and verified its absence'
    }
}
