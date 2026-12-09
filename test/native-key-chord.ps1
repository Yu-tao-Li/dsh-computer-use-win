# Inspect real native packets without calling SendInput or changing key state.
$ErrorActionPreference='Stop'
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '../scripts/windows-uia.ps1'),[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'Backend source does not parse'}
$definition=$ast.Find({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$script:WcuCs'},$true)
Invoke-Expression $definition.Extent.Text
Add-Type -TypeDefinition $script:WcuCs
function Check {param($Condition,$Message) if(-not $Condition){throw $Message}}
$packet=[WindowsComputerUseNative]::KeyChordPacket(@('ctrl','a'),0)
Check ($packet.Count -eq 4) 'Ctrl+A packet length'
Check (($packet | ForEach-Object {$_.U.ki.wVk}) -join ',' -eq '17,65,65,17') 'Ctrl+A ordering'
Check (($packet | ForEach-Object {$_.U.ki.dwFlags -band 2}) -join ',' -eq '0,0,2,2') 'Balanced key down/up'
foreach($event in $packet){Check ($event.U.ki.dwExtraInfo.ToInt64() -eq 0x44534857) 'Own input must carry marker'}
$held=[WindowsComputerUseNative]::KeyChordPacket(@('ctrl','a'),2)
Check ($held.Count -eq 2) 'User-held Ctrl must not be pressed or released by the agent'
foreach($keys in @(@('esc'),@('enter'),@('F24'),@('pageup'),@('ctrl','alt','delete'))){
  $packet=[WindowsComputerUseNative]::KeyChordPacket($keys,0)
  Check (($packet.Count % 2) -eq 0) 'Balanced named-key packet'
  foreach($event in $packet){Check ($event.U.ki.dwExtraInfo.ToInt64() -eq 0x44534857) 'Named-key marker'}
}
$refused=$false;try{[void][WindowsComputerUseNative]::KeyChordPacket(@('esc'),2)}catch{$refused=$_.Exception.Message -match 'COMPUTER_USE_MODIFIERS_HELD'}
Check $refused 'Unexpected user-held modifier must reject input'

# Issue #131: Verify ASCII shortcuts (Ctrl+A/C/V/Z, a, 0) work under Russian (ru-RU, 00000419) keyboard layout.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WcuKeyboardLayoutTest {
  [DllImport("user32.dll")] public static extern IntPtr GetKeyboardLayout(uint idThread);
  [DllImport("user32.dll")] public static extern int GetKeyboardLayoutList(int nBuff, [Out] IntPtr[] lpList);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr LoadKeyboardLayout(string pwszKLID, uint Flags);
  [DllImport("user32.dll")] public static extern IntPtr ActivateKeyboardLayout(IntPtr hkl, uint Flags);
  [DllImport("user32.dll")] public static extern bool UnloadKeyboardLayout(IntPtr hkl);
  [DllImport("user32.dll")] public static extern short VkKeyScanW(char ch);
}
"@
$origHkl = [WcuKeyboardLayoutTest]::GetKeyboardLayout(0)
$countBefore = [WcuKeyboardLayoutTest]::GetKeyboardLayoutList(0, $null)
$beforeList = New-Object IntPtr[] $countBefore
if ($countBefore -gt 0) { [void][WcuKeyboardLayoutTest]::GetKeyboardLayoutList($countBefore, $beforeList) }
$ruHkl = [WcuKeyboardLayoutTest]::LoadKeyboardLayout('00000419', 0x00000080) # KLF_NOTELLSHELL
Check ($ruHkl -ne [IntPtr]::Zero) 'LoadKeyboardLayout(00000419) must succeed for ru-RU regression test'
$wasLoaded = $false
foreach ($h in $beforeList) { if ($h -eq $ruHkl) { $wasLoaded = $true; break } }
try {
  $prev = [WcuKeyboardLayoutTest]::ActivateKeyboardLayout($ruHkl, 0)
  Check ($prev -ne [IntPtr]::Zero) 'ActivateKeyboardLayout(ru-RU) must succeed'
  Check ([WcuKeyboardLayoutTest]::VkKeyScanW([char]'a') -eq -1) 'Sanity check: VkKeyScanW(a) must be -1 under ru-RU'
  $ruCases = @(
    @{ keys = @('ctrl','a'); expect = '17,65,65,17' },
    @{ keys = @('ctrl','c'); expect = '17,67,67,17' },
    @{ keys = @('ctrl','v'); expect = '17,86,86,17' },
    @{ keys = @('ctrl','z'); expect = '17,90,90,17' },
    @{ keys = @('ctrl','shift','z'); expect = '17,16,90,90,16,17' },
    @{ keys = @('a'); expect = '65,65' },
    @{ keys = @('0'); expect = '48,48' }
  )
  foreach ($tc in $ruCases) {
    $pkt = [WindowsComputerUseNative]::KeyChordPacket($tc.keys, 0)
    $vks = ($pkt | ForEach-Object { $_.U.ki.wVk }) -join ','
    Check ($vks -eq $tc.expect) "ru-RU chord $($tc.keys -join '+') expected $($tc.expect) got $vks"
  }
  $badNonAscii = $false
  try { [void][WindowsComputerUseNative]::KeyChordPacket(@([string][char]0x00E9), 0) } catch { $badNonAscii = $_.Exception.Message -match 'cannot be mapped' }
  Check $badNonAscii 'Unmappable non-ASCII key must still fail clearly under ru-RU'
} finally {
  if ($origHkl -ne [IntPtr]::Zero) { [void][WcuKeyboardLayoutTest]::ActivateKeyboardLayout($origHkl, 0) }
  if (-not $wasLoaded -and $ruHkl -ne [IntPtr]::Zero) { [void][WcuKeyboardLayoutTest]::UnloadKeyboardLayout($ruHkl) }
}

Write-Output 'PASS tagged chord packets, ordering, balanced releases, named keys, ru-RU layout chords, and user-held modifier preservation; no physical input'
