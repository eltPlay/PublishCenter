# list-chrome-instances.ps1 -- list Chrome main processes that carry a CDP port and a user-data-dir.
# ASCII-ONLY source on purpose: PowerShell reads .ps1 as GBK, so non-ASCII text breaks parsing
# (workspace lesson 0914). Chinese profile paths inside command lines are read via WMI and written
# out as UTF-8 JSON, which keeps them intact for Node to parse.
# NOTE 1014: param() MUST stay the first executable statement of this file. With any executable
#   line above it PowerShell parses "param" as a command call (The term param is not recognized),
#   $OutFile never binds, the JSON never lands, and server.js chromeRows() swallows that as []
#   => the idle reaper stops reclaiming instances with no log line at all (broke 10-12, found 10-14).
param([Parameter(Mandatory = $true)][string]$OutFile)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
# createdAtMs (epoch ms, UTC) feeds the 0921 age gate in lib/idle-close.js: a headless externally-owned
# instance must be reclaimed by process age, which needs the real birth time, not "since server start".
# Ticks math (100ns per tick) avoids the Kind=Local vs Kind=Utc trap in [datetime]'1970-01-01' subtraction.
$epochTicks = (New-Object DateTime(1970,1,1,0,0,0,[DateTimeKind]::Utc)).Ticks
$rows = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction Stop | Where-Object {
    $_.CommandLine -match '--remote-debugging-port=' -and $_.CommandLine -notmatch '--type='
} | ForEach-Object {
    $isHeadless = [bool]($_.CommandLine -match '--headless')
    $proc = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
    $hwnd = $(if ($proc) { [long]$proc.MainWindowHandle } else { 0 })
    [pscustomobject]@{
        pid         = $_.ProcessId
        port        = [regex]::Match($_.CommandLine, '--remote-debugging-port=(\d+)').Groups[1].Value
        udd         = [regex]::Match($_.CommandLine, '--user-data-dir="?([^"]+?)"?( --|$)').Groups[1].Value
        headless    = $isHeadless
        mainWindowHandle = $hwnd
        mainWindowTitle  = $(if ($proc) { [string]$proc.MainWindowTitle } else { '' })
        visibleWindow    = [bool](-not $isHeadless -and $hwnd -ne 0)
        createdAtMs = [long](($_.CreationDate.ToUniversalTime().Ticks - $epochTicks) / 10000)
    }
}
# ConvertTo-Json on a single object emits an object, not an array -> wrap so Node always gets an array
$json = ConvertTo-Json -InputObject @($rows) -Compress -Depth 4
[System.IO.File]::WriteAllText($OutFile, $json, [System.Text.UTF8Encoding]::new($false))
Write-Output ("instances=" + @($rows).Count)
