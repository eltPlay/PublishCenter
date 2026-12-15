# win_state.ps1 -- report the OS window state of the Chrome instance holding a given CDP port.
# ASCII-ONLY source on purpose: PowerShell reads .ps1 as GBK, so non-ASCII breaks parsing (workspace lesson).
# Output is UTF-8 JSON (profile paths from WMI can contain Chinese).
param([Parameter(Mandatory = $true)][int]$Port, [Parameter(Mandatory = $true)][string]$OutFile)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win32Probe {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@
$proc = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {
    $_.CommandLine -match "--remote-debugging-port=$Port" -and $_.CommandLine -notmatch '--type='
} | Select-Object -First 1
$out = [pscustomobject]@{ port = $Port; exists = [bool]$proc; pid = 0; headless = $false; hwnd = 0; visible = $false; minimized = $false; left = 0; top = 0; right = 0; bottom = 0; title = '' }
if ($proc) {
    $p = Get-Process -Id $proc.ProcessId
    $out.pid = $proc.ProcessId
    $out.headless = [bool]($proc.CommandLine -match '--headless')
    $h = $p.MainWindowHandle
    $out.hwnd = [int64]$h
    if ($h -ne 0) {
        $out.visible = [Win32Probe]::IsWindowVisible($h)
        $out.minimized = [Win32Probe]::IsIconic($h)
        $r = New-Object Win32Probe+RECT
        [void][Win32Probe]::GetWindowRect($h, [ref]$r)
        $out.left = $r.Left; $out.top = $r.Top; $out.right = $r.Right; $out.bottom = $r.Bottom
        $out.title = $p.MainWindowTitle
    }
}
[System.IO.File]::WriteAllText($OutFile, (ConvertTo-Json -InputObject $out -Compress -Depth 4), [System.Text.UTF8Encoding]::new($false))
Write-Output ("exists=" + $out.exists + " pid=" + $out.pid + " hwnd=" + $out.hwnd + " visible=" + $out.visible + " minimized=" + $out.minimized + " rect=" + $out.left + "," + $out.top + "," + $out.right + "," + $out.bottom)
