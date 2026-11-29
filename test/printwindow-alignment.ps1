# Synthetic PrintWindow pixels and actual bitmap crop. No desktop read/input.
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
. (Join-Path $PSScriptRoot 'core-references.ps1')
Add-Type -ReferencedAssemblies (Get-HelperReferences) -TypeDefinition @'
using System;using System.Drawing;
public static class WindowsComputerUseNative {
 public struct RECT{public int left,top,right,bottom;}
 public static int Left=93,Top=91,BorderX=7,BorderY=9;
 // Physical pixels per pixel the window paints in: 1 for a DPI-aware window,
 // 1.5 for a DPI-unaware window that Windows scales at 150 % (issue #108).
 public static double Scale=1.0;
 static int L(double v){return (int)Math.Round(v/Scale);}
 public static bool GetWindowRect(IntPtr h,out RECT r){r=new RECT{left=Left,top=Top,right=Left+400+2*BorderX,bottom=Top+300+2*BorderY};return true;}
 public static int DwmGetWindowAttribute(IntPtr h,int attr,out RECT r,int size){r=new RECT{left=Left+BorderX,top=Top+BorderY,right=Left+BorderX+400,bottom=Top+BorderY+300};return 0;}
 // The window's own rect, as GetWindowRect reports it in the window's DPI context.
 public static RECT PrintWindowRect(IntPtr h,RECT outer){
  if(Scale==1.0)return outer;
  return new RECT{left=0,top=0,right=L(outer.right-outer.left),bottom=L(outer.bottom-outer.top)};
 }
 // A scaled window paints at its own size into the top-left of the surface.
 public static bool PrintWindow(IntPtr h,IntPtr dc,uint flags){
  using(var g=Graphics.FromHdc(dc)){
   g.Clear(Color.Black);
   int x=L(BorderX),y=L(BorderY),w=L(400),hgt=L(300),m=Scale==1.0?1:4;
   g.FillRectangle(Brushes.Green,x,y,w,hgt);
   g.FillRectangle(Brushes.Red,x,y,m,m);
   g.FillRectangle(Brushes.Blue,x+w-m,y+hgt-m,m,m);
  }return true;
 }
}
'@
$source=[IO.File]::ReadAllText((Join-Path $PSScriptRoot '../scripts/windows-uia.ps1'),[Text.Encoding]::UTF8)
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'Backend does not parse'}
foreach($name in @('Invoke-Safe','Get-ExtendedFrameBounds','Try-PrintWindowCapture')){
 $f=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)
 . ([scriptblock]::Create($f.Extent.Text))
}
function Test-Dominant {
 param([Drawing.Color]$Pixel,[string]$Channel)
 $values=@{R=[int]$Pixel.R;G=[int]$Pixel.G;B=[int]$Pixel.B}
 $main=$values[$Channel];$rest=@($values.Keys|Where-Object{$_ -ne $Channel}|ForEach-Object{$values[$_]})
 return ($main -gt 60 -and $main -gt 2*($rest|Measure-Object -Maximum).Maximum)
}
$checks=0
foreach($origin in @(@(93,91),@(-1407,-609))){
 [WindowsComputerUseNative]::Left=$origin[0];[WindowsComputerUseNative]::Top=$origin[1]
 foreach($border in @(@(0,0),@(7,9),@(16,16))){
  [WindowsComputerUseNative]::BorderX=$border[0];[WindowsComputerUseNative]::BorderY=$border[1]
  [WindowsComputerUseNative]::Scale=1.0
  $bitmap=Try-PrintWindowCapture 42 400 300
  if($null -eq $bitmap){throw 'Synthetic PrintWindow capture was rejected'}
  try{
   if($bitmap.Width -ne 400 -or $bitmap.Height -ne 300){throw 'Visible frame dimensions drifted'}
   if($bitmap.GetPixel(0,0).ToArgb() -ne [Drawing.Color]::Red.ToArgb()){throw 'Visible frame origin is offset'}
   if($bitmap.GetPixel(399,299).ToArgb() -ne [Drawing.Color]::Blue.ToArgb()){throw 'Visible frame lower edge is offset'}
  }finally{$bitmap.Dispose()}
  $checks++
  # Issue #108: a DPI-unaware window paints at its own smaller size. The
  # capture must still fill the physical frame, so image pixels stay screen
  # pixels (imageScale 1) instead of leaving the window in the top-left corner.
  foreach($scale in @(1.25,1.5,2.0)){
   [WindowsComputerUseNative]::Scale=$scale
   $bitmap=Try-PrintWindowCapture 42 400 300
   if($null -eq $bitmap){throw "Scaled PrintWindow capture was rejected at $scale"}
   try{
    if($bitmap.Width -ne 400 -or $bitmap.Height -ne 300){throw "Scaled capture is not the physical frame size at $scale"}
    if(-not (Test-Dominant $bitmap.GetPixel(1,1) 'R')){throw "Scaled capture origin is offset at $scale"}
    if(-not (Test-Dominant $bitmap.GetPixel(398,298) 'B')){throw "Scaled capture lower edge is offset at $scale (issue #108)"}
    if(-not (Test-Dominant $bitmap.GetPixel(398,150) 'G') -or -not (Test-Dominant $bitmap.GetPixel(200,298) 'G')){throw "Scaled capture leaves the frame's right or lower part empty at $scale (issue #108)"}
   }finally{$bitmap.Dispose()}
   $checks++
  }
 }
}
[WindowsComputerUseNative]::Scale=1.0
Write-Output ('PASS PrintWindow visible-frame pixel alignment: '+$checks+' cases including negative origins, 0/7/9/16px invisible borders and DPI-scaled windows at 125/150/200% (issue #108); no desktop read/input')
