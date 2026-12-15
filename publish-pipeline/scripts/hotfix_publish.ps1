# hotfix_publish.ps1 -- COMPANY side: publish the rules fast lane and push a pull now (1105).
#
# 1208 退役 geo-1008：配图三类不再发到客户机，GEO skill 热修车道停止（共享位目录置只读观察 30 天）。
#   本脚本只剩 rules 一条车道：从当前工作树跑 publish_rules.ps1，然后经 8443 命令道推一轮拉取。
#   geo-1008 构建器已归档到 _archive/geo-1008-retired-20261208/build_geo_hotfix.py，不再调用。
#
# TIMING (1105 user decision)
#   Publish + verify => queue a pull on every machine immediately; no 04:20 wait and
#   no priority levels. The bundle is a full snapshot of the tree, not a patch: repeated
#   publishes overwrite the same lane directory, so nothing piles up -- the machine always
#   pulls the latest snapshot. The scheduled 04:20 pull stays as a safety net for a
#   missed push. -NoPush is the only defer path (the automatic 05:40 share rebuild uses it:
#   it must not swap files in the middle of a class).
#
# USAGE (company machine)
#   powershell -NoProfile -ExecutionPolicy Bypass -File hotfix_publish.ps1
#   ... -AllowDrift                     skip the customer-baseline drift gate
#   ... -NoPush                         publish only (daily 05:40 rebuild uses this)
#   ... -Machines example_d,example_a        narrow the push target list
#   ... -DryRun                         show the plan, write/queue nothing
#
# EXIT CODES: 0 ok / 1 child failure / 2 setup problem
param(
  [ValidateSet('rules')] [string]$Lanes = 'rules',
  [string]$ShareRoot = 'D:/path/to/ops-share\deploy',
  [string]$CustomerWsRoot = 'D:/path/to/workspace',
  [string[]]$Machines = @(),
  [switch]$NoPush,
  [switch]$AllowDrift,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'
# 1109：子进程（python）打印的是 UTF-8。控制台/管道默认按 cp936 解码 ⇒ 门禁列出的文件名全是乱码，
# 乱码的告警等于没有告警。两件一起做：让 python 固定输出 UTF-8，让本进程按 UTF-8 解码其字节。
try { $env:PYTHONIOENCODING = 'utf-8' } catch {}
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$py   = Join-Path $root 'runtime\python\python.exe'
$rulesDir = Join-Path $ShareRoot 'rules'
$psExe    = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

if (-not (Test-Path -LiteralPath $py)) { Write-Host "[x] python runtime missing: $py"; exit 2 }

function Invoke-Child([string]$exe, [string[]]$argv, [string]$label) {
  if ($DryRun) {
    Write-Host ('[plan] ' + $label + ': ' + $exe + ' ' + ($argv -join ' '))
    return 0
  }
  $out = & $exe $argv 2>&1
  $rc = $LASTEXITCODE
  $out | ForEach-Object { Write-Host ('     ' + $_) }
  if ($rc) { Write-Host ('[x] ' + $label + ' failed exit=' + $rc); return $rc }
  return 0
}

Write-Host ('[hotfix] lanes=' + $Lanes + ' share=' + $ShareRoot)

# 0) 客户机基线漂移门（1109）。本脚本从**公司机工作树**取文件；客户机就地改并提交的代码若
#    没回流工作树，这里打出来的就是旧版，推下去直接把客户机那版盖掉（1109 示例企业D ld_gate.js /
#    ld_topic_plan.py 实测）。判据正本＝check_customer_baseline_drift.py（按行集合比内容）。
#    1112：本门按「本次实发清单」判（--lane-scope）；默认的全量更新包白名单继续由
#    make_update_package.py 那条路径使用。否则 903 件里的客户机漂移会误拦只发十几件的热修。
#    -AllowDrift 的语义是「我知道有漂移，坚持发」。
if (-not $AllowDrift) {
  $driftScript = Join-Path $PSScriptRoot 'check_customer_baseline_drift.py'
  if (Test-Path -LiteralPath $driftScript) {
    # 只读体检，-DryRun 也照跑：预演时把「真发会被拒」提前暴露出来，比事后发现好。
    $driftOut = & $py $driftScript --strict --lane-scope 2>&1
    $driftRc = $LASTEXITCODE
    $driftOut | ForEach-Object { Write-Host ('     ' + $_) }
    if ($driftRc -eq 1) {
      Write-Host '[x] REFUSED: 客户机上有公司机没有的代码改动（上面列出的件）。现在发＝把它们盖回旧版。'
      Write-Host '    正办：runtime\python\python.exe publish-pipeline\scripts\check_customer_baseline_drift.py --lane-scope --sync-from <机器> --apply'
      Write-Host '          → git diff review（真分叉的件只能人工 merge）→ 提交 → 重跑本脚本'
      Write-Host '    确认无害要发：重跑加 -AllowDrift。'
      exit 1
    }
    if ($driftRc -ne 0) {
      Write-Host ('[!] baseline drift gate 没跑成（exit=' + $driftRc + '）⇒ 本次**未体检**（不是通过），继续出包')
    }
  } else {
    Write-Host '[!] baseline drift gate 脚本缺失 ⇒ 本次**未体检**（不是通过），继续出包'
  }
}

# 1) build the rules lane from the current tree snapshot
$rc = Invoke-Child -exe $psExe -argv @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'publish_rules.ps1'), '-ShareRoot', $ShareRoot) -label 'rules lane publish'
if ($rc) { exit $rc }

# 2) manifest summary
$rm = $null
try { $rm = Get-Content -LiteralPath (Join-Path $rulesDir 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json }
catch { Write-Host ('[x] unreadable manifest: ' + (Join-Path $rulesDir 'manifest.json')) }
if ($rm) {
  $n = @($rm.files).Count
  Write-Host ('[hotfix] ' + $rm.channel + ' builtAt=' + $rm.builtAt + ' files=' + $n)
}

# 3) delivery: publish + verify => pull now. -NoPush is the only defer path (daily 05:40).
if ($NoPush) {
  Write-Host '[hotfix] -NoPush: share refreshed; the next 04:20 rules pull will pick it up'
  exit 0
}
if ($DryRun) { Write-Host '[plan] DRY RUN - no commands queued'; exit 0 }

$targets = @()
if ($Machines.Count) { $targets = @($Machines) }
else {
  $inboxRoot = Join-Path $ShareRoot 'inbox'
  if (Test-Path -LiteralPath $inboxRoot) {
    $targets = @(Get-ChildItem -LiteralPath $inboxRoot -Directory -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
  }
}
if (-not $targets.Count) { Write-Host '[!] no machines to push (no inbox folders and -Machines empty)'; exit 0 }

# 1105: do NOT assume the workspace directory name. A wrong path used to
# throw CommandNotFound twice and still exit 0 ($LASTEXITCODE stayed empty) -- the exact
# "green but did nothing" shape this repo keeps fixing. Probe, then fail loud.
$cmdText = @"
`$ErrorActionPreference = 'Stop'
try {
  `$cand = @('$CustomerWsRoot', 'D:/path/to/workspace', 'D:/path/to/workspace') | Where-Object { `$_ -and (Test-Path (Join-Path `$_ 'publish-pipeline\scripts\pull_rules.ps1')) }
  `$ws = @(`$cand) | Select-Object -First 1
  if (-not `$ws) { throw 'workspace not found (tried $CustomerWsRoot / D:/path/to/workspace / D:/path/to/workspace)' }
  & (Join-Path `$ws 'publish-pipeline\scripts\pull_rules.ps1') -WsRoot `$ws
  `$rulesRc = `$LASTEXITCODE
  if (`$rulesRc) { exit `$rulesRc }
  exit 0
} catch {
  Write-Host ('[x] ' + `$_.Exception.Message)
  exit 2
}
"@
$tmp = Join-Path $env:TEMP ('hotfix-push-' + [guid]::NewGuid().ToString('N') + '.txt')
[IO.File]::WriteAllText($tmp, $cmdText, [Text.UTF8Encoding]::new($false))
$wbCmd = Join-Path $PSScriptRoot 'wb_cmd.ps1'
$failed = 0
try {
  foreach ($m in $targets) {
    Write-Host ('[push] ' + $m + ' (timeout 1800s)')
    $rc = Invoke-Child -exe $psExe -argv @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $wbCmd, '-Action', 'new', '-Lane', 'system', '-Machine', $m, '-Tag', 'hotfix', '-Note', 'hotfix', '-TimeoutSec', '1800', '-ShareRoot', $ShareRoot, '-CmdFile', $tmp) -label ('queue pull on ' + $m)
    if ($rc) { $failed++ }
  }
} finally {
  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}
Write-Host ('[push] queued on {0}/{1} machine(s); the poller picks it up within its interval (~5 min)' -f ($targets.Count - $failed), $targets.Count)
Write-Host '[push] receipt: powershell -File wb_cmd.ps1 -Action status -Machine <name>'
if ($failed) { exit 1 }
exit 0
