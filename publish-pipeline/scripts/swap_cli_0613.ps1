# swap_cli_0613.ps1 -- upgrade the customer mcode CLI from 0.6.12 to 0.6.13
#
# WHAT: one-shot component swap on the customer machine (ExampleD / WORKSTATION-A).
#   It replaces D:\mcode-client\code with the 0.6.13 package and leaves a rollback copy.
#   The daily wrapper (daily_publish.ps1, renamed 1112; mcode is the optional executor) is NOT touched: it points at D:\mcode-client\code\cli.js,
#   so the new version is picked up automatically.
#
# HOW IT RUNS: customer-side, over the HTTP channel, on the SYSTEM lane
#   (same identity as the 1020 upgrade -- after both swaps the code dir owner is NT AUTHORITY\SYSTEM).
#   The USER lane is whitelisted and will REFUSE this script (REFUSED-NOT-WHITELISTED).
#
# STEPS: busy-guard -> backup data dir -> download + sha256 -> stage -> swap -> isolated smoke -> rollback on failure.
#   * busy-guard: aborts if any `node.exe cli.js exec` run is in flight (never swap under a live batch).
#   * data backup: D:\mcode-client-data-bak-20261026\v2\sqlite + config.yaml.
#   * node_modules: the npm tarball ships NO node_modules, and 0.6.13 adds @trycua/cua-driver +
#     @ubjs/node (Computer Use plugin only -- the exec path is proven to run without them), so the
#     installed node_modules is carried over with robocopy instead of a fresh npm install.
#   * smoke: two real calls (GA name and Preview name) against an ISOLATED data dir
#     (D:\mcode-client-smoke-data-0613b) so the production sqlite is never opened by the probe.
#   * rollback: on any smoke failure the new dir is removed and code.bak-* is renamed back.
#
# DEPLOY: copy to the company-side share D:/path/to/ops-share\deploy\mcode-cli\ (served read-only by
#   deploy_http_server.js), then let the customer pull it:
#     curl -H "x-wb-token: <token>" -o D:\mcode-client\_pkg\swap_cli_0613.ps1 \
#          http://203.0.113.10:8443/dl/mcode-cli/swap_cli_0613.ps1
#     powershell -NoProfile -ExecutionPolicy Bypass -File D:\mcode-client\_pkg\swap_cli_0613.ps1
#
# ASCII only on purpose: the customer PS is 5.1, which mis-decodes non-ASCII script files.
$ErrorActionPreference = 'Continue'
$log = 'D:\mcode-client\_pkg\swap_cli_0613.log'
function L($m) { $line = ((Get-Date -Format 'HH:mm:ss') + ' ' + $m); Add-Content -Path $log -Value $line -Encoding UTF8; Write-Output $line }

$zipName = 'mcode-cli-0613-20261026.zip'
$want    = 'DE1FC947E3CE4AB407327DA23E0B8FCB67847A0B91ECA4AFA7875FC604D08C05'
$tokFil  = 'D:\wbops\channel-token.txt'
$url     = 'http://203.0.113.10:8443/dl/mcode-cli/' + $zipName
$code    = 'D:\mcode-client\code'
$bak     = 'D:\mcode-client\code.bak-0.6.12-20261026'
$node    = 'D:\mcode-client\node24\node.exe'
$cfg     = 'D:\mcode-client\config.yaml'
$stage   = 'D:\mcode-client\_pkg\stage-0613b'
$sw      = 'D:\mcode-client-smoke-work-0613b'
$sd      = 'D:\mcode-client-smoke-data-0613b'
$zip     = 'D:\mcode-client\_pkg\' + $zipName

L '=== swap start ==='

# 0) do not touch a machine with a run in flight
$busy = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'cli\.js.*exec' })
if ($busy.Count -gt 0) { foreach ($b in $busy) { L ('BUSY pid=' + $b.ProcessId) }; L 'ABORT busy'; exit 20 }
L 'GUARD ok'

# 1) backup data dir essentials (sqlite + config)
New-Item -ItemType Directory -Force -Path 'D:\mcode-client-data-bak-20261026\v2' | Out-Null
Copy-Item 'D:\mcode-client-data\v2\sqlite' 'D:\mcode-client-data-bak-20261026\v2\sqlite' -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item 'D:\mcode-client-data\config.yaml' 'D:\mcode-client-data-bak-20261026\config.yaml' -Force -ErrorAction SilentlyContinue
L ('BACKUP sqlite=' + (Test-Path 'D:\mcode-client-data-bak-20261026\v2\sqlite\runtime-state.sqlite'))

# 2) download + verify
$t = (Get-Content $tokFil -Raw).Trim()
& curl.exe -sS -f --max-time 900 -H ('x-wb-token: ' + $t) -o $zip $url
if ($LASTEXITCODE -ne 0) { L ('ABORT download rc=' + $LASTEXITCODE); exit 21 }
$h = (Get-FileHash $zip -Algorithm SHA256).Hash.ToUpper()
L ('HASH ' + $h)
if ($h -ne $want) { L 'ABORT hash mismatch'; exit 22 }
L ('SIZE ' + (Get-Item $zip).Length)

# 3) stage
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$newCode = Join-Path $stage 'code'
& tar.exe -xf $zip -C $stage
if ($LASTEXITCODE -ne 0) {
  L 'tar failed, fallback Expand-Archive'
  Expand-Archive -Path $zip -DestinationPath $stage -Force
}
if (-not (Test-Path (Join-Path $newCode 'cli.js'))) { L 'ABORT stage missing cli.js'; Get-ChildItem $stage | ForEach-Object { $_.Name } | Out-String | Write-Output; exit 24 }
# the npm tarball ships no node_modules; carry the installed one over (0.6.13 adds cua-driver/@ubjs,
# only used by the Computer Use plugin -- the exec path is proven to run without them)
if (Test-Path (Join-Path $code 'node_modules')) {
  L 'CARRY node_modules from current install'
  & robocopy (Join-Path $code 'node_modules') (Join-Path $newCode 'node_modules') /E /NFL /NDL /NJH /NJS /NP | Out-Null
  $rcCopy = $LASTEXITCODE
  L ('CARRY_RC=' + $rcCopy)
  if ($rcCopy -ge 8) { L 'ABORT robocopy failed'; exit 25 }
}
L 'STAGED ok'

# 4) swap
if (Test-Path $bak) { Remove-Item $bak -Recurse -Force }
if (Test-Path $code) { Rename-Item -Path $code -NewName (Split-Path $bak -Leaf) }
Move-Item -Path $newCode -Destination $code
$ver = (& $node (Join-Path $code 'cli.js') --version 2>&1) -join ' '
L ('VERSION ' + $ver)

# 5) smoke with an isolated data dir (never touch the production data dir)
New-Item -ItemType Directory -Force -Path $sw | Out-Null
$env:MINIMAX_DATA_DIR = $sd
$smokeFailed = $false
foreach ($m in @('minimax_api/MiniMax-M3.1-Flash','minimax_api/MiniMax-M3.1-Flash-Preview')) {
  $out = & $node (Join-Path $code 'cli.js') exec --cwd $sw --config $cfg --model $m --permission off --prompt-mode work --timeout 240s 'reply with exactly: ok' 2>&1
  $rc = $LASTEXITCODE
  L ('SMOKE ' + $m + ' EXIT ' + $rc)
  L ('SMOKE_TAIL ' + (($out | Select-Object -Last 3) -join ' | '))
  if ($rc -ne 0) { $smokeFailed = $true }
}

# 6) rollback on failure
if ($smokeFailed) {
  L 'ROLLBACK'
  Remove-Item $code -Recurse -Force
  Rename-Item -Path $bak -NewName 'code'
  L 'ROLLBACK done'
  exit 23
}
L 'OK 0.6.13 in place'
exit 0
