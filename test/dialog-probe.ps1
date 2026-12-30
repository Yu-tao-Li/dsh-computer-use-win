param([string]$ParentClass,[string]$Message)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
public class CuTestPrompt {
 [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateWindowEx(int ex,string cl,string title,int style,int x,int y,int w,int h,IntPtr owner,IntPtr menu,IntPtr inst,IntPtr param);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int MessageBox(IntPtr o,string msg,string title,int flags);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string cl,string title);
 [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h,int cmd);
 public static void Run(string cl,string msg) {
   var p=CreateWindowEx(0,cl,"CU wizard test",0x10cf0000,110,90,500,320,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero);
   if(p==IntPtr.Zero)throw new System.ComponentModel.Win32Exception();
   string title="Setup "+System.Diagnostics.Process.GetCurrentProcess().Id;
   var worker = new Thread(()=>{for(int i=0;i<200;i++){var h=FindWindow("#32770",title);if(h!=IntPtr.Zero && GetWindow(h,4)==p){Console.WriteLine("READY "+p.ToInt64()+" "+h.ToInt64());Console.Out.Flush();return;}Thread.Sleep(50);}});
   worker.IsBackground=true; worker.Start();
   int pressed=MessageBox(p,msg,title,4);
   Console.WriteLine("PRESSED "+pressed);Console.Out.Flush();
 }
}
'@
[CuTestPrompt]::Run($ParentClass,$Message)
