# wb_open_browser.ps1 -- one-line pop of a platform backend browser window ON A CUSTOMER BOX.
# WHY THIS EXISTS: open-platform.js is the canonical popper (profile/port same-source with the
#   publish engine, WMI-detached so the window survives, headless auto-respawn, auto-jump to
#   the draft box). wb_cmd -Lane user is the only channel allowed to run browser commands (the
#   SYSTEM lane hard-refuses them: DPAPI login-state destruction, 1012 toutiao incident).
#   This file is thin glue: build the whitelisted command, queue it, wait for the receipt,
#   print stdout. The window then appears on the customer box desktop -> view/operate it via
#   MeshCentral remote control. On the COMPANY box itself skip this wrapper and run
#   open-platform.js directly.
# USAGE (ASCII-only source: pass the CJK enterprise name as the argument, never in this file)
#   .\wb_open_browser.ps1 -Enterprise <ent>                      # customer box example_d, weixin
#   .\wb_open_browser.ps1 -Enterprise <ent> -Platform sohu -Machine example_d
#   .\wb_open_browser.ps1 -Enterprise <ent> -Url 'https://mp.weixin.qq.com/cgi-bin/home?...'
#   Options passed through: -UseHome -Force -Extra '<raw flags>'. NOTE: never add --hold here
#   (it blocks forever -> the queue command would time out; just re-run if the window died).
# LIFECYCLE NOTES
#   - user-lane poller (PublishCenter-InboxPollUser-<M>, legacy WorkBuddy-InboxPollUser-<M>)
#     ticks ~1min AND only runs while a desktop
#     user is signed in: if the box is at the lock/login screen the wait WILL time out -- that
#     is the machine, not the script. Log a session in first (MeshCentral console).
#   - open-platform.js writes a 15-min .publishing keep-alive heartbeat; the 9876 idle reclaimer
#     on that box may reap the window ~15min after nobody touches it. Re-run this wrapper to
#     bring it back (same profile, login state untouched).
#   - ASCII-only source (PS 5.1 GBK trap). CJK enters only via argv / receipt JSON, never here.
param(
  [Parameter(Mandatory = $true)][string]$Enterprise,
  [string]$Platform = 'weixin',
  [string]$Machine  = 'longding',
  [string]$Url      = '',
  [switch]$UseHome,   # NOT $Home -- $Home is a read-only PS automatic variable (1014 live trap)
  [switch]$Force,
  [string]$Extra = '',
  [int]$WaitSec = 300,
  [switch]$DryRun,    # print the exact user-lane command and exit (no queue, no browser)
  [string]$RemoteWs   = '',
  [string]$ShareRoot  = 'D:/path/to/ops-share\deploy',
  [string]$ReturnRoot = 'D:/path/to/ops-share\wbops\return'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

# 1102: the user-lane executor only accepts an UNQUOTED `node <script>` command line (a leading
# `&` is rejected as shell chaining), and the workspace path differs per box (company vs customer).
if (-not $RemoteWs) {
  if ($Machine -eq 'longding') { $RemoteWs = 'D:/path/to/workspace' } else { $RemoteWs = 'D:/path/to/workspace' }
}
$node = Join-Path $RemoteWs 'runtime\node\node.exe'
$opj  = Join-Path $RemoteWs 'publish-pipeline\scripts\open-platform.js'
if ($node -match '\s' -or $opj -match '\s') {
  throw ("workspace path contains spaces; the user-lane whitelist needs unquoted node/index paths: {0}" -f $RemoteWs)
}

# PS-syntax command (the user-lane executor re-runs it via -EncodedCommand, UTF-16 safe).
# No leading `&`: SHELL_META blocks it on the user lane; bare unquoted paths pass the whitelist.
$cmd = "$node $opj $Enterprise $Platform"
if ($Url)   { $cmd += " --url `"$Url`"" }
if ($UseHome) { $cmd += ' --home' }
if ($Force) { $cmd += ' --force' }
if ($Extra) { $cmd += ' ' + $Extra }

if ($DryRun) {
  Write-Host ("[pop] DRYRUN machine={0} cmd={1}" -f $Machine, $cmd)
  exit 0
}

# Pre-flight: user-lane heartbeat age (>15min = lane dead, the pop would silently queue forever).
$hb = Join-Path $ReturnRoot (Join-Path $Machine 'heartbeat-user.json')
if (Test-Path $hb) {
  $ageMin = [math]::Round(((Get-Date) - (Get-Item $hb).LastWriteTime).TotalMinutes)
  if ($ageMin -gt 15) { Write-Host ("[pop] WARN: user-lane heartbeat age={0}min (>15) -- poller likely not running / nobody signed in on {1}" -f $ageMin, $Machine) }
  else { Write-Host ("[pop] user lane ONLINE (heartbeat age={0}min)" -f $ageMin) }
} else {
  Write-Host ("[pop] WARN: no heartbeat-user.json for {0} yet -- is the user-lane poller installed on that box?" -f $Machine)
}

# Queue via wb_cmd (single source of truth for inbox mechanics), discover id by dir diff.
$inboxDir = Join-Path $ShareRoot ("inbox-user\{0}" -f $Machine)
if (-not (Test-Path $inboxDir)) { New-Item -ItemType Directory -Force $inboxDir | Out-Null }
$before = @(Get-ChildItem $inboxDir -Filter 'cmd-*.json' -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
& (Join-Path $PSScriptRoot 'wb_cmd.ps1') -Action new -Lane user -Tag pop -Machine $Machine -Cmd $cmd -TimeoutSec 240 -Note ("pop-browser {0}/{1}" -f $Enterprise, $Platform) | Out-Null
Start-Sleep -Seconds 1
$after = @(Get-ChildItem $inboxDir -Filter 'cmd-*.json' -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
$fresh = @($after | Where-Object { $before -notcontains $_ })
if ($fresh.Count -eq 0) { Write-Host '[pop] FAIL: command not queued (dir diff empty)'; exit 4 }
$id = [IO.Path]::GetFileNameWithoutExtension($fresh[-1])
Write-Host ("[pop] queued {0} :: {1}" -f $id, $cmd)

# Wait for the receipt (user lane writes return\<M>\inbox-user-out\<id>.json).
$outDir  = Join-Path $ReturnRoot (Join-Path $Machine 'inbox-user-out')
$receipt = Join-Path $outDir ($id + '.json')
$deadline = (Get-Date).AddSeconds($WaitSec)
while ((Get-Date) -lt $deadline) {
  if (Test-Path $receipt) {
    $r = Get-Content $receipt -Raw -Encoding UTF8 | ConvertFrom-Json
    Write-Host ("[pop] exit={0} timedOut={1} note={2}" -f $r.exit, $r.timedOut, $r.note)
    if ($r.stdout) { Write-Host '--- stdout ---'; Write-Host $r.stdout }
    if ($r.stderr) { Write-Host '--- stderr ---'; Write-Host $r.stderr }
    if ([string]$r.stdout -match 'REFUSED') {
      Write-Host '[pop] REFUSED by lane rules -- check lane/whitelist above.'
      exit 5
    }
    if ($r.exit -eq 0) {
      Write-Host ("[pop] OK: window should be on {0}'s desktop -- open MeshCentral remote view for {0}." -f $Machine)
    }
    exit $r.exit
  }
  Start-Sleep -Seconds 5
}
Write-Host ("[pop] TIMEOUT after {0}s waiting for receipt {1}" -f $WaitSec, $id)
Write-Host ('[pop] hints: (a) nobody signed in on that desktop -> user-lane task does not run; (b) machine offline -> wb_cmd -Action status -Machine ' + $Machine + ' -Lane user; (c) re-run later, command may still land and pop the window.')
exit 6
