# normalize_window.ps1 -- force every titled window of the Chrome instance holding <Port> onto the screen,
# and bring its main window to the foreground (so the user need not click the taskbar button).
# ASCII-ONLY source (PowerShell reads .ps1 as GBK; non-ASCII breaks parsing).
# Why: CDP can only reach windows that host a page; Chrome also restores old windows (parked off-screen by
# the publish pipeline) that CDP cannot normalise. This is the OS-level belt-and-braces pass.
# 0925: a plain SetForegroundWindow from a background process is refused by Windows (the taskbar button just
# flashes and the window stays in the taskbar until the user clicks it). WinNorm.ForceForeground lifts that
# restriction via AttachThreadInput, so the opened window really comes to the front.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File normalize_window.ps1 -Port 9237 [-X 80] [-Y 80]
# W/H default 1280x960: 80+960=1040 = the measured work-area bottom (screen 1920x1080, taskbar 40px).
param([Parameter(Mandatory = $true)][int]$Port, [int]$X = 80, [int]$Y = 80, [int]$W = 1280, [int]$H = 960)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class WinNorm {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int idx);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public static List<long> Titled(uint target) {
    var list = new List<long>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == target && IsWindowVisible(h) && (GetWindowLong(h, -16) & 0x00C00000) != 0) list.Add(h.ToInt64());
      return true;
    }, IntPtr.Zero);
    return list;
  }
  // Windows only lets the foreground process call SetForegroundWindow for real; a background caller merely
  // flashes the taskbar button. Attaching our input queue to the current foreground thread makes our thread
  // count as foreground, so the call goes through. Detach immediately afterwards.
  public static bool ForceForeground(IntPtr h) {
    IntPtr fg = GetForegroundWindow();
    uint fgPid;
    uint fgThread = GetWindowThreadProcessId(fg, out fgPid);
    uint me = GetCurrentThreadId();
    bool attached = false;
    if (fgThread != 0 && fgThread != me) attached = AttachThreadInput(fgThread, me, true);
    ShowWindow(h, 9);                 // SW_RESTORE
    BringWindowToTop(h);
    bool ok = SetForegroundWindow(h);
    if (attached) AttachThreadInput(fgThread, me, false);
    return ok;
  }
}
"@ -ErrorAction Stop
$proc = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {
    $_.CommandLine -match "--remote-debugging-port=$Port" -and $_.CommandLine -notmatch '--type='
} | Select-Object -First 1
if (-not $proc) { Write-Output "no-instance-on-port=$Port"; exit 0 }
# work area (screen minus taskbar) - used to catch windows that are on-screen but simply taller/wider than the display
Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$SW_RESTORE = 9; $HWND_TOP = 0; $SWP_SHOWWINDOW = 0x40
$n = 0
foreach ($h in [WinNorm]::Titled([uint32]$proc.ProcessId)) {
    $r = New-Object WinNorm+RECT
    [void][WinNorm]::GetWindowRect([IntPtr]$h, [ref]$r)
    $off = ($r.Left -lt 0 -or $r.Top -lt 0)
    $min = [WinNorm]::IsIconic([IntPtr]$h)
    $tooBig = $false
    if ($wa) {
        $tooBig = (($r.Right - $r.Left) -gt $wa.Width) -or (($r.Bottom - $r.Top) -gt ($wa.Height + 40))
    }
    if ($off -or $min -or $tooBig) {
        [void][WinNorm]::ShowWindow([IntPtr]$h, $SW_RESTORE)
        [void][WinNorm]::SetWindowPos([IntPtr]$h, [IntPtr]$HWND_TOP, $X, $Y, $W, $H, $SWP_SHOWWINDOW)
        $n++
        Write-Output ("fixed hwnd=" + $h + " was=[" + $r.Left + "," + $r.Top + "," + $r.Right + "," + $r.Bottom + "] minimized=" + $min + " tooBig=" + $tooBig)
    } else {
        Write-Output ("ok    hwnd=" + $h + " rect=[" + $r.Left + "," + $r.Top + "," + $r.Right + "," + $r.Bottom + "]")
    }
}
# put the first (usually the only real) window in front - real foreground, not just a taskbar flash
$first = [WinNorm]::Titled([uint32]$proc.ProcessId) | Select-Object -First 1
$fg = 'False'
if ($first) { $fg = [WinNorm]::ForceForeground([IntPtr]$first).ToString() }
Write-Output ("normalized=" + $n + " pid=" + $proc.ProcessId + " foreground=" + $fg)
