# win_enum.ps1 -- enumerate ALL top-level titled windows of the Chrome instance holding a CDP port.
# ASCII-ONLY source (PowerShell reads .ps1 as GBK). Output: UTF-8 JSON array.
# Note: Windows PowerShell 5.1 has no System.Text.Json, so C# returns delimited strings and
# PowerShell builds the JSON (ConvertTo-Json escapes the titles correctly).
param([Parameter(Mandatory = $true)][int]$Port, [Parameter(Mandatory = $true)][string]$OutFile)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class WinEnum {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int idx);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public static List<string> ForPid(uint target) {
    var list = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == target) {
        RECT r; GetWindowRect(h, out r);
        var sb = new StringBuilder(300); GetWindowTextW(h, sb, 300);
        int style = GetWindowLong(h, -16);
        if ((style & 0x00C00000) != 0) {
          list.Add(h.ToInt64() + "|" + (IsWindowVisible(h) ? "1" : "0") + "|" + (IsIconic(h) ? "1" : "0")
            + "|" + r.Left + "," + r.Top + "," + r.Right + "," + r.Bottom + "|" + sb.ToString());
        }
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@ -ErrorAction Stop
$proc = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {
    $_.CommandLine -match "--remote-debugging-port=$Port" -and $_.CommandLine -notmatch '--type='
} | Select-Object -First 1
if (-not $proc) { [System.IO.File]::WriteAllText($OutFile, '[]', [System.Text.UTF8Encoding]::new($false)); Write-Output "no instance on port $Port"; exit }
$rows = @()
foreach ($s in [WinEnum]::ForPid([uint32]$proc.ProcessId)) {
    $p = $s.Split('|', 5)
    $rows += [pscustomobject]@{ hwnd = [int64]$p[0]; visible = ($p[1] -eq '1'); minimized = ($p[2] -eq '1'); rect = $p[3]; title = $p[4] }
}
$json = ConvertTo-Json -InputObject @($rows) -Compress -Depth 4
[System.IO.File]::WriteAllText($OutFile, $json, [System.Text.UTF8Encoding]::new($false))
Write-Output ("pid=" + $proc.ProcessId + " windows=" + @($rows).Count)
foreach ($r in $rows) { Write-Output ("  hwnd=" + $r.hwnd + " visible=" + $r.visible + " minimized=" + $r.minimized + " rect=" + $r.rect + " title=" + $r.title) }
