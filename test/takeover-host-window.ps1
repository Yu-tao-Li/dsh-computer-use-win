# A stand-in for DSH's own window in takeover-native.mjs: a plain window that
# never takes focus. When the flag file appears it sends itself to the bottom
# of the stack, as the backend does for a point DSH's window covers.
param([Parameter(Mandatory=$true)][string]$Flag)
$ErrorActionPreference = 'Stop'
Add-Type -WarningAction SilentlyContinue -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public sealed class WcuTestHost : Form {
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  readonly Timer poll = new Timer();
  public WcuTestHost(string flag) {
    Text = "DSH takeover test host"; StartPosition = FormStartPosition.Manual; Bounds = new Rectangle(120, 120, 900, 700);
    poll.Interval = 50;
    poll.Tick += delegate {
      if (!System.IO.File.Exists(flag)) return;
      System.IO.File.Delete(flag);
      // HWND_BOTTOM; no move, size or activation.
      SetWindowPos(Handle, new IntPtr(1), 0, 0, 0, 0, 0x0013);
    };
    poll.Start();
    Shown += delegate {
      string image = System.Diagnostics.Process.GetCurrentProcess().MainModule.FileName.Replace("\\", "\\\\");
      Console.Out.WriteLine("WCU_TEST_HOST {\"hwnd\":" + Handle.ToInt64() + ",\"exe\":\"" + image + "\"}");
      Console.Out.Flush();
    };
  }
  protected override bool ShowWithoutActivation { get { return true; } }
}
'@
[System.Windows.Forms.Application]::Run((New-Object WcuTestHost $Flag))
