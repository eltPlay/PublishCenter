# list-chrome-processes.ps1 -- every chrome.exe with parent pid + working set, for the instance memory
# report (scripts/chrome-instances.js). Deliberately a SEPARATE script from list-chrome-instances.ps1:
# that one is the reaper's source of truth and only returns main processes (no --type=), so the extra
# child rows here can never leak into recycle decisions.
# ASCII-ONLY source on purpose: PowerShell reads .ps1 as GBK, so non-ASCII text breaks parsing
# (workspace lesson 0914). Chinese profile paths are read via WMI and written out as UTF-8 JSON.
param([Parameter(Mandatory = $true)][string]$OutFile)
$ErrorActionPreference = 'SilentlyContinue'
$epochTicks = (New-Object DateTime(1970,1,1,0,0,0,[DateTimeKind]::Utc)).Ticks
$rows = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ForEach-Object {
    [pscustomobject]@{
        pid         = $_.ProcessId
        ppid        = $_.ParentProcessId
        wsBytes     = [long]$_.WorkingSetSize
        port        = [regex]::Match($_.CommandLine, '--remote-debugging-port=(\d+)').Groups[1].Value
        udd         = [regex]::Match($_.CommandLine, '--user-data-dir="?([^"]+?)"?( --|$)').Groups[1].Value
        headless    = [bool]($_.CommandLine -match '--headless')
        isMain      = [bool]($_.CommandLine -match '--remote-debugging-port=' -and $_.CommandLine -notmatch '--type=')
        createdAtMs = [long](($_.CreationDate.ToUniversalTime().Ticks - $epochTicks) / 10000)
    }
}
$json = ConvertTo-Json -InputObject @($rows) -Compress -Depth 4
[System.IO.File]::WriteAllText($OutFile, $json, [System.Text.UTF8Encoding]::new($false))
Write-Output ("processes=" + @($rows).Count)
