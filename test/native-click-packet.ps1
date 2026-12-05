# Compile the shipped C# but inspect packets only. Never calls SendInput.
$ErrorActionPreference='Stop'
$source=[IO.File]::ReadAllText((Join-Path $PSScriptRoot '../scripts/windows-uia.ps1'),[Text.Encoding]::UTF8)
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'Backend does not parse'}
$assignment=$ast.Find({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$script:WcuCs'},$true)
$code=$assignment.Right.Expression.Value
Add-Type -TypeDefinition $code
$checks=0
foreach($screen in @(@(0,0,1920,1080),@(-2560,-1440,6400,2880),@(100,-500,5120,2160),@(0,0,1,1),@(0,0,65536,65536))){
 $left,$top,$width,$height=$screen
 foreach($point in @(@($left,$top),@(($left+$width-1),($top+$height-1)),@(($left+[int][Math]::Floor($width/2)),($top+[int][Math]::Floor($height/2))))){
  $packet=[WindowsComputerUseNative]::ClickPacket($point[0],$point[1],$left,$top,$width,$height,2,4)
  if($packet.Length -ne 3 -or $packet[0].U.mi.dwFlags -ne 49153 -or $packet[1].U.mi.dwFlags -ne 2 -or $packet[2].U.mi.dwFlags -ne 4){throw 'Packet must atomically position, press, release on the virtual desktop'}
  $actualX=[int][Math]::Floor([double]$packet[0].U.mi.dx*$width/65536)+$left
  $actualY=[int][Math]::Floor([double]$packet[0].U.mi.dy*$height/65536)+$top
  if($actualX -ne $point[0] -or $actualY -ne $point[1]){throw 'Absolute mapping did not recover the exact pixel'}
  $checks++
 }
}
$rejected=$false;try{[void][WindowsComputerUseNative]::ClickPacket(-1,0,0,0,1920,1080,2,4)}catch{$rejected=$true}
if(-not $rejected){throw 'An out-of-screen point must be rejected'}
# Foreground glide, recorded instead of moving the pointer: placed about
# every millisecond, easing in and out, 200-450 ms. A busy machine may pause
# the thread, so each step is checked against the curve at its own time
# rather than by its size.
$plan=[WindowsComputerUseNative]::GlidePlan(0,0,1000,0)
$times=@();$xs=@();for($i=0;$i -lt $plan.Length;$i+=3){$times+=$plan[$i];$xs+=$plan[$i+1];if($plan[$i+2] -ne 0){throw 'A straight glide must stay on its line'}}
if($xs[-1] -ne 1000){throw 'The glide must end exactly on the target'}
for($i=1;$i -lt $xs.Count;$i++){if($xs[$i] -lt $xs[$i-1]){throw 'The glide must not turn back'}}
if($xs[0] -gt 10){throw 'The glide must start slowly, not jump'}
$expected=[WindowsComputerUseNative]::GlideMs(1000)
for($i=0;$i -lt $xs.Count-1;$i++){$ideal=1000*[WindowsComputerUseNative]::GlideEase([Math]::Min([double]1,[double]$times[$i]/$expected));if([Math]::Abs($xs[$i]-$ideal) -gt 40){throw ('Glide step '+$i+' at '+$times[$i]+' ms is at '+$xs[$i]+' px, the curve says '+[Math]::Round($ideal))}}
if($times[-1] -lt $expected-1 -or $times[-1] -gt $expected+250){throw ('The glide took '+$times[-1]+' ms, expected about '+$expected)}
$gaps=@();for($i=1;$i -lt $times.Count;$i++){$gaps+=$times[$i]-$times[$i-1]}
$median=($gaps|Sort-Object)[[int][Math]::Floor($gaps.Count/2)]
if($xs.Count -lt 15 -or $median -gt 20){throw ('Too few glide steps: '+$xs.Count+' steps, median gap '+$median+' ms')}
if([Math]::Abs([WindowsComputerUseNative]::GlideEase(0.5)-0.5) -gt 1e-9 -or [WindowsComputerUseNative]::GlideEase(1) -ne 1){throw 'Minimum-jerk easing'}
$checks++
Write-Output ('PASS shipped atomic click packets: '+$checks+' exact pixel mappings, negative virtual origins, virtual-desktop flag and edge validation; no physical input')
