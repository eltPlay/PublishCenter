# ops_status_board.ps1 -- COMPANY-side daily status board for customer machines (0929).
#
# WHAT IT DOES
#   Scans the intranet ops share (D:/path/to/ops-share\wbops) for every customer machine
#   that has a git bare repo and/or an alert return folder, and renders ONE
#   markdown table: per machine today's publish counts (from progress.json as
#   pushed by the customer's taskbook step 9), last commit, latest alert verdict,
#   workspace version vs the update version currently on the deploy share.
#   1026: the FIRST table row is the company machine itself (local daily-run-log + a
#   read-only Qoder probe of running_at/next_run_at). Before this, a missed 06:00
#   shift on the company machine had no same-day signal (FlightWatch only watches
#   customers; the next check was the 00:00 tidy task, ~18h later).
#   Output: workspace 产物库/文档/_运营/发布结果/<YYYY-MM>/客户机发布状态-<YYYYMMDD>.md (daily snapshot)
#       + D:/path/to/ops-share\status\latest.md (the copy humans actually look at).
#
# DATA CONTRACT (customer machines fill it in automatically)
#   wbops\return\<m>\opencode_channel_alerts.log   (taskbook step 9 copy)
#   wbops\return\<m>\heartbeat.json / heartbeat-user.json   (1013: wb_poll_inbox.ps1 PUTs one
#                                                        per poll cycle per lane; file mtime =
#                                                        liveness, content = wsVer/9876/runAs)
#   wbops\<m>\*.git HEAD contains:
#     publish-pipeline/VERSION.json                   -> workspace version (repo-root path kept as
#                                                        fallback for the _selftest fixture only)
#     publish-pipeline/progress.json                -> per-item {status,date,...}
#
# USAGE
#   powershell -NoProfile -ExecutionPolicy Bypass -File ops_status_board.ps1
#   -OpsRoot D:/path/to/ops-share\wbops -ShareRoot D:/path/to/ops-share\deploy
#
# SCHEDULING (company machine; 0929 实际注册＝Register-ScheduledTask，非手敲 schtasks)
#   Task PublishCenter-OpsStatusBoard (legacy WorkBuddy-OpsStatusBoard) (SYSTEM, hidden): daily 09:30, repeats every 1h all day
#   (1026: duration was PT4H -> the mirror stopped at 13:30 and stayed stale until next morning;
#    now PT23H59M with StopAtDurationEnd=false).
#   View mirrors:  D:/path/to/ops-share\view\<machine>\  (read-only, fetch+reset --hard origin/<branch>)
param(
  [string]$OpsRoot   = 'D:/path/to/ops-share\wbops',
  [string]$ShareRoot = 'D:/path/to/ops-share\deploy',
  # 0929: read-only mirrors of every customer bare repo land here so the company
  # side can open today's 成稿/链接汇总表 without touching the customer machine.
  [string]$ViewRoot  = 'D:/path/to/ops-share\view',
  # 1023: outputs became parameters so test_ops_status_board.ps1 can run the real script
  # against a temp fixture instead of us eyeballing a green table. Defaults unchanged.
  [string]$OutDir    = '',
  [string]$StatusDir = 'D:/path/to/ops-share\status'
)
# 0929 fix: this board runs under Windows PowerShell 5.1 whose console CP (GBK) mangles the
# Chinese inside `git show ...:VERSION.json` -> ConvertFrom-Json silently fails -> wsVer '-'.
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$ErrorActionPreference = 'Stop'
$ProgressPreference   = 'SilentlyContinue'

$root    = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$today   = Get-Date -Format 'yyyy-MM-dd'
$git     = if (Get-Command git -ErrorAction SilentlyContinue) { 'git' } else { Join-Path $root 'runtime\git\cmd\git.exe' }
# 1023 root cause of the silent green: this task runs as SYSTEM while every repo under
# D:/path/to/ops-share is owned by the desktop Administrator. Git 2.36+ refuses foreign-owned
# repos ("detected dubious ownership") and every call below just returned non-zero into
# $null -- so the view mirror froze at 10-13 while the row still read "镜像已对齐".
# Per-invocation -c safe.directory=* keeps the trust inside this script (no global config).
$gitTrust = @('-c', 'safe.directory=*')
$wanted  = @()
# 'secrets' is the key-rotation staging dir, and '_*' are fixtures -- both excluded from the
# HTTP server's machines() whitelist, so the board must not show them as machine rows (1013).
# 1023: 'tokens' is the per-machine token dir (deploy_http_server.js excludes it from its
# machine whitelist) -- listing it as a machine invented a row that can never report anything.
# 1103: the same underscore rule applies to return\<m> (server machines() and the repo-parent
# scan above both treat leading-underscore names as fixtures/watchers, not customer machines).
$repoParents = Get-ChildItem $OpsRoot -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -notin @('return', 'secrets', 'tokens') -and -not $_.Name.StartsWith('_') }
foreach ($d in $repoParents) { $wanted += $d.Name }
$retDir = Join-Path $OpsRoot 'return'
foreach ($d in (Get-ChildItem $retDir -Directory -ErrorAction SilentlyContinue | Where-Object { -not $_.Name.StartsWith('_') })) { if ($wanted -notcontains $d.Name) { $wanted += $d.Name } }

$targetVer = if (Test-Path (Join-Path $ShareRoot 'updates\LATEST.txt')) { (Get-Content (Join-Path $ShareRoot 'updates\LATEST.txt') -Raw).Trim() } else { '?' }

# ---- 1026: 公司机自己的一行 ------------------------------------------------------------
# WHY: 本表原来只有客户机；FlightWatch(12:30) 也只查客户机，于是公司机 06:00 班没跑的
# 第一条信号要等到次日 00:00 瘦身任务第零步（约 18 小时后）。06:00 是 Qoder 单发 cron、
# 没有重试，所以「今天有没有台账行」必须当天上午就能看见。完成态只认台账（1015 定论：
# lastRunStatus/lastDurationMs 不可信）。
$coStatus = '⏳ 今日未见回执'; $coHb = '—'; $coDone = '无记录'
$coVer = '-'; $coCommit = '-'; $coAlert = '-'; $coSum = '-'
$svc9876 = $false
try {
  $tc = New-Object System.Net.Sockets.TcpClient
  $iar = $tc.BeginConnect('127.0.0.1', 9876, $null, $null)
  if ($iar.AsyncWaitHandle.WaitOne(500)) { $svc9876 = $tc.Connected }
  $tc.Close()
} catch {}
$qoderProcs = @(Get-Process -Name 'Qoder' -ErrorAction SilentlyContinue)
$coHb = if ($qoderProcs.Count) { '🟢 Qoder 在线' } else { '🔴 Qoder 未运行' }
$coHb += ('｜9876=' + $svc9876)
$vjf = Join-Path $root 'publish-pipeline\VERSION.json'
if (Test-Path $vjf) { try { $coVer = (Get-Content $vjf -Raw -Encoding UTF8 | ConvertFrom-Json).version } catch {} }
# local commit: same foreign-owner trap as the customer repos (this task runs as SYSTEM,
# the repo belongs to the desktop user) -> per-invocation safe.directory, never global.
$prevEAP2 = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'
try {
  $raw = & $git @gitTrust -C $root log -1 --date='format:%m-%d %H:%M' --format='%ad|%s' 2>&1
  $raw = (($raw | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }) -join "`n")
  if ($raw) {
    $coCommit = ($raw -split '\|', 2)[0] + ' ' + (($raw -split '\|', 2)[1] -replace '\|', '/')
    if ($coCommit.Length -gt 60) { $coCommit = $coCommit.Substring(0, 57) + '...' }
  }
} catch {}
$ErrorActionPreference = $prevEAP2
$coAlertFile = Join-Path $root '临时文件\opencode_channel_alerts.log'
if (Test-Path $coAlertFile) {
  $cl = @(Get-Content $coAlertFile -Encoding UTF8 | Where-Object { $_ -match '\S' })
  if ($cl.Count) {
    $coAlert = ($cl[-1] -replace '\s+', ' ').Trim()
    if ($coAlert.Length -gt 90) { $coAlert = $coAlert.Substring(0, 87) + '...' }
  }
}
# skipped day (weekend/holiday): no ledger row is normal, not an alarm.
$skipToday = $false
$prevEAP3 = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'
try {
  $null = & (Join-Path $root 'runtime\node\node.exe') (Join-Path $root 'publish-pipeline\scripts\skip_days.js') check $today 2>&1
  if ($LASTEXITCODE -ne 0) { $skipToday = $true }
} catch {}
$ErrorActionPreference = $prevEAP3
$coRows = @()
try {
  $led = Get-Content (Join-Path $root 'publish-pipeline\daily-run-log.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $coRows = @($led.runs | Where-Object { $_.date -eq $today })
} catch {}
if ($coRows.Count) {
  $coDone = (($coRows | ForEach-Object {
    $tm = ''
    if ([string]$_.at -match '\s(\d{1,2}:\d{2})') { $tm = $Matches[1] }
    ('{0}={1} {2}' -f $_.customer, $_.status, $tm).Trim()
  }) -join '；')
  $lastRow = $coRows[-1]
  if ($lastRow.status -eq 'complete') { $coStatus = '✅ 完成' }
  elseif ($lastRow.status -eq 'partial') { $coStatus = '⚠ 未完成' }
  else { $coStatus = ('▶ 进行中（{0}）' -f $lastRow.status) }
} elseif ($skipToday) { $coStatus = '⏭ 今日跳过' }
elseif ((Get-Date).Hour -ge 9) { $coStatus = '⚠ 今日未记账（06:00 班未跑？）' }
# Qoder automation DB, read-only: running_at is the only place "running / stuck" lives.
# 1014: a stale running_at silently blocked the next day's dispatch and the day was lost.
# 1110: host moved to Qoder CN (com.qodercn.app.stable); international path kept as fallback, CN wins when present.
$qtasks = @()
$qdbAll = foreach ($u in (Get-ChildItem (Join-Path $env:SystemDrive 'Users') -Directory -ErrorAction SilentlyContinue)) {
  foreach ($d in 'com.qodercn.app.stable', 'com.qoder.app.stable') {
    $cand = Join-Path $u.FullName ('AppData\Roaming\' + $d + '\main.sqlite')
    if (Test-Path $cand) { Get-Item $cand }
  }
}
$qdb = $qdbAll | Where-Object { $_.FullName -match 'qodercn' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $qdb) { $qdb = $qdbAll | Sort-Object LastWriteTime -Descending | Select-Object -First 1 }
$pyExe = Join-Path $root 'runtime\python\python.exe'
if ($qdb -and (Test-Path $pyExe)) {
  $pyCode = "import sqlite3,sys,json;c=sqlite3.connect('file:'+sys.argv[1].replace(chr(92),'/')+'?mode=ro',uri=True);q='select task_id,running_at,next_run_at,last_run_at,last_run_status from scheduled_tasks where deleted_at is null';cur=c.execute(q);cols=[d[0] for d in cur.description];print(json.dumps([dict(zip(cols,r)) for r in cur.fetchall()]))"
  $prevEAP4 = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'
  try {
    $qout = (& $pyExe -c $pyCode $qdb.FullName 2>$null) -join ''
    if ($qout) { $qtasks = $qout | ConvertFrom-Json }
  } catch {}
  $ErrorActionPreference = $prevEAP4
}
$qRunAge = $null
foreach ($qt in $qtasks) {
  if ($qt.running_at) {
    $h = ((Get-Date) - [DateTimeOffset]::FromUnixTimeMilliseconds([long]$qt.running_at).LocalDateTime).TotalHours
    if ($null -eq $qRunAge -or $h -gt $qRunAge) { $qRunAge = $h }
  }
}
if ($null -ne $qRunAge) {
  $coSum = ('Qoder 在跑 {0:N1}h' -f $qRunAge)
  if ($qRunAge -gt 6) {
    $coStatus += (' / ⚠Qoder 僵尸标记 {0:N1}h' -f $qRunAge)
    $coSum += '（>6h，多半是 running_at 没释放）'
  }
  if ($coStatus -like '⚠ 今日未记账*') { $coStatus = '▶ 进行中（未记账）' }
} else {
  $qnext = $qtasks | Where-Object { $_.next_run_at } | Sort-Object { [long]$_.next_run_at } | Select-Object -First 1
  if ($qnext) { $coSum = ('Qoder 空闲（下一步 {0}）' -f ([DateTimeOffset]::FromUnixTimeMilliseconds([long]$qnext.next_run_at).LocalDateTime.ToString('MM-dd HH:mm'))) }
  else { $coSum = 'Qoder 空闲（无下一步）' }
}
if (-not $qoderProcs.Count) { $coStatus += ' / ⚠Qoder 未运行' }
$companyRow = [pscustomobject]@{
  机器 = 'company（本机）'; 状态 = $coStatus; 心跳 = $coHb; 用户道 = '—（无用户道）'; 今日完成 = $coDone
  工作空间版本 = $coVer; 最近提交 = $coCommit; 告警末行 = $coAlert; 汇总 = $coSum; 规则信息 = '—（公司机）'
}

$rows = @(foreach ($m in $wanted) {
  # ---- alerts side
  $alertFile = Join-Path $retDir "$m\opencode_channel_alerts.log"
  $alertLast = '-'; $alertTag = ''; $alertToday = $false; $completeToday = $false
  if (Test-Path $alertFile) {
    $lines = @(Get-Content $alertFile -Encoding UTF8 | Where-Object { $_ -match '\S' })
    if ($lines.Count) {
      $alertLast = ($lines[-1] -replace '\s+', ' ').Trim()
      if ($alertLast.Length -gt 90) { $alertLast = $alertLast.Substring(0, 87) + '...' }
      foreach ($tag in 'COMPLETE','NEEDS-AUTH','NEEDS-HUMAN','BLOCKED-HIGH','INCOMPLETE','ABORT','GUARD-ERROR') {
        if ($lines[-1] -match $tag) { $alertTag = $tag; break }
      }
      if ($lines[-1] -match ('{0}-' -f (Get-Date -Format 'MM-dd')) -or $alertTag) { $alertToday = $true }
      # 1013:「今天写过 COMPLETE 行」必须扫整份日志，不能只看末行——收尾被硬杀时末行是 ZOMBIE-KILLED，
      # COMPLETE 落在前一行（1013-10-13 示例企业D日批实测：11:58 写 COMPLETE，12:01 被 age>hardcap 杀）。
      $completeToday = (@($lines | Where-Object { $_ -like ('{0}*' -f $today) -and $_ -match '\bCOMPLETE\b' }).Count -gt 0)
    }
  }
  # ---- heartbeat side (1013): freshness proves the machine is alive NOW, and whether the
  # user-lane poller runs. wb_poll_inbox.ps1 PUTs /ul/<m>/heartbeat[-user].json every cycle,
  # so the stored file's mtime IS the liveness signal -- no more guessing "machine offline"
  # vs "task did not run" out of http-channel.log (that misdiagnosis happened on 1012).
  $hbSys = '-'; $hbUser = '-'
  $hbDefs = @(
    [pscustomobject]@{ File = 'heartbeat.json';      Kind = 'sys' },
    [pscustomobject]@{ File = 'heartbeat-user.json'; Kind = 'user' }
  )
  foreach ($def in $hbDefs) {
    $f = Join-Path $retDir ("$m\" + $def.File)
    $cell = '— 未见'
    if (Test-Path $f) {
      $ageMin = [math]::Round(((Get-Date) - (Get-Item $f).LastWriteTime).TotalMinutes)
      $mark = if ($ageMin -le 15) { '🟢' } else { '🔴' }
      $cell = ('{0} {1}min前' -f $mark, $ageMin)
      try {
        $hb = Get-Content $f -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($def.Kind -eq 'sys') { $cell += ('｜{0}｜9876={1}' -f $hb.wsVer, $hb.svc9876) }
        else { $cell += ('｜{0}' -f $hb.runAs) }
      } catch { $cell += '｜parse?' }
    }
    if ($def.Kind -eq 'sys') { $hbSys = $cell } else { $hbUser = $cell }
  }
  # ---- git side
  $wsVer = '-'; $commit = '-'; $doneToday = '-'; $st = '⏳ 待首批回传'; $view = '-'
  $repo = Get-ChildItem (Join-Path $OpsRoot $m) -Directory -Filter '*.git' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($repo) {
    # Bare repos here may have HEAD->master while the customer pushes main (customer
    # git init -b main), so probe a ref that actually exists instead of trusting HEAD.
    $gd = $repo.FullName
    $prevEAP = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'
    $ref = $null
    foreach ($cand in 'HEAD', 'main', 'master') {
      $null = & $git @gitTrust --git-dir=$gd rev-parse --quiet --verify $cand 2>&1
      if ($LASTEXITCODE -eq 0) { $ref = $cand; break }
    }
    $hasCommits = [bool]$ref
    $log = ''
    if ($hasCommits) {
      $raw = & $git @gitTrust --git-dir=$gd log -1 --date='format:%m-%d %H:%M' --format='%ad|%s' $ref 2>&1
      $log = (($raw | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }) -join "`n")
    }
    if ($hasCommits -and $log) {
      $commit = ($log -split '\|', 2)[0] + ' ' + (($log -split '\|', 2)[1] -replace '\|', '/')
      if ($commit.Length -gt 60) { $commit = $commit.Substring(0, 57) + '...' }
      # VERSION.json location: real customer repos mirror the company layout (publish-pipeline/);
      # the _selftest fixture put it at repo root. Try both, keep diagnostics visible.
      $vj = @()
      foreach ($vp in @('publish-pipeline/VERSION.json', 'VERSION.json')) {
        $vj = & $git @gitTrust --git-dir=$gd show ("${ref}:" + $vp) 2>&1 | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }
        if ($LASTEXITCODE -eq 0 -and $vj) { break }
      }
      if ($LASTEXITCODE -eq 0 -and $vj) { try { $wsVer = (($vj -join "`n") | ConvertFrom-Json).version } catch { $wsVer = "parse?:$($_.Exception.Message.Substring(0,60))" } } else { $wsVer = "showrc=$LASTEXITCODE vj=$(@($vj).Count)" }
      $pj = & $git @gitTrust --git-dir=$gd show "${ref}:publish-pipeline/progress.json" 2>&1 | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }
      if ($LASTEXITCODE -eq 0 -and $pj) {
        try {
          $obj = $pj | ConvertFrom-Json
          $byPlat = @{}
          foreach ($p in $obj.PSObject.Properties) {
            $v = $p.Value
            # 1023 fix: progress.json carries {status,url,mode,ts} and NO date field (measured:
            # 1200 entries, 0 with .date), so the old `$v.date -eq $today` test never matched and
            # this column has been printing "0 (今日)" for every machine, every day. Derive the
            # day from ts (epoch ms, local); keep .date as a fallback for hand-made fixtures.
            $day = $null
            if ($v.ts) { try { $day = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$v.ts).LocalDateTime.ToString('yyyy-MM-dd') } catch { $day = $null } }
            if (($day -eq $today -or $v.date -eq $today) -and $v.status -eq 'done') {
              $plat = ($p.Name -split ':')[-1]
              $byPlat[$plat] = 1 + $byPlat[$plat]
            }
          }
          if ($byPlat.Count) { $doneToday = (($byPlat.GetEnumerator() | Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ' ') }
          else { $doneToday = "0 (今日)" }
        } catch { $doneToday = 'parse?' }
      }
    }
    # ---- read-only mirror pull (0929): clone/fetch this machine's bare repo and
    # point the 汇总 cell at today's 链接汇总表 + 成稿 count, all read from disk.
    $branch = $null
    if ($hasCommits) {
      $b = (& $git @gitTrust --git-dir=$gd rev-parse --abbrev-ref $ref 2>&1) | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }
      $branch = (($b | Select-Object -First 1) -join '').Trim()
    }
    if ($branch -and $branch -ne 'HEAD') {
      $vd = Join-Path $ViewRoot $m
      $mirrorErr = ''
      if (-not (Test-Path (Join-Path $vd '.git'))) {
        New-Item -ItemType Directory -Force $ViewRoot | Out-Null
        $null = & $git @gitTrust clone --quiet --branch $branch $gd $vd 2>&1
        if ($LASTEXITCODE -ne 0) { $mirrorErr = "clone rc=$LASTEXITCODE" }
      } else {
        $null = & $git @gitTrust -C $vd fetch --quiet origin 2>&1
        if ($LASTEXITCODE -ne 0) { $mirrorErr = "fetch rc=$LASTEXITCODE" }
        $null = & $git @gitTrust -C $vd reset --quiet --hard ("origin/" + $branch) 2>&1
        if ($LASTEXITCODE -ne 0 -and -not $mirrorErr) { $mirrorErr = "reset rc=$LASTEXITCODE" }
      }
      # rc=0 is NOT proof of freshness: a fetch that pulls nothing also returns 0 while the
      # mirror stays behind -- that is exactly how 10-13 kept reading "已对齐". Compare shas.
      if (-not $mirrorErr) {
        $ms = ((& $git @gitTrust -C $vd rev-parse HEAD 2>&1) | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | Select-Object -First 1)
        $bs = ((& $git @gitTrust --git-dir=$gd rev-parse $ref 2>&1) | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | Select-Object -First 1)
        $ms = ("" + $ms).Trim(); $bs = ("" + $bs).Trim()
        if (-not $ms -or -not $bs) { $mirrorErr = 'rev-parse 无输出' }
        elseif ($ms -ne $bs) { $mirrorErr = ('落后 mirror=' + $ms.Substring(0, [Math]::Min(8, $ms.Length)) + ' 裸仓=' + $bs.Substring(0, [Math]::Min(8, $bs.Length))) }
      }
      $docDir = Join-Path $vd '产物库\文档'
      if ($mirrorErr) {
        $view = "❌ 镜像未同步($mirrorErr)——本列产物数不可信"
      } elseif (Test-Path $docDir) {
        $compact = Get-Date -Format 'yyyyMMdd'
        $tbl = Get-ChildItem $docDir -Filter ("*链接汇总表-*" + $compact + "*.md") -ErrorAction SilentlyContinue | Select-Object -First 1
        $drafts = @(Get-ChildItem $docDir -Filter ("*-" + $compact + "*.md") -ErrorAction SilentlyContinue |
                    Where-Object { $_.Name -notmatch '链接汇总表|运行记录' })
        if ($tbl)  { $view = ("📋 {0}（成稿 {1} 篇）" -f $tbl.Name, $drafts.Count) }
        elseif ($drafts.Count) { $view = ("今日成稿 {0} 篇（无汇总表）" -f $drafts.Count) }
        else { $view = '镜像已对齐（今日暂无产物）' }
      } elseif (Test-Path $vd) { $view = '镜像无产物库目录' } else { $view = '镜像拉取失败' }
    }
    $ErrorActionPreference = $prevEAP
  }
  # Alert verdict is independent of git availability (a machine may alert NEEDS-AUTH
  # before it ever pushed a commit).
  $st = switch ($alertTag) {
    'COMPLETE'     { '✅ 完成' }
    'NEEDS-AUTH'   { '❌ 需重新授权' }
    'NEEDS-HUMAN'  { '❌ 补跑超限需人' }
    'BLOCKED-HIGH' { '⚠ 拦截偏多' }
    'INCOMPLETE'   { '⚠ 未完成' }
    'ABORT'        { '❌ 中止' }
    'GUARD-ERROR'  { '❌ 守卫异常' }
    default        { if ($commit -match (Get-Date -Format 'MM-dd')) { '▶ 有活动(无告警行)' } else { '⏳ 今日未见回执' } }
  }
  # 1208：客户机规则差异＝正常状态（客户机由用户远程控制、按各自实际发布情况实时调整）。
  # 只落「规则信息」列留痕：不进「状态」列，也不参与任何待处理计数。
  $rulesInfo = '—'
  $rulesStatePath = Join-Path $retDir ("$m\rules-state.json")
  if (Test-Path -LiteralPath $rulesStatePath) {
    try {
      $rs = Get-Content -LiteralPath $rulesStatePath -Raw -Encoding UTF8 | ConvertFrom-Json
      $ruleNames = @()
      foreach ($group in @($rs.differing, $rs.missing, $rs.conflicts)) {
        if ($null -eq $group) { continue }
        foreach ($x in @($group)) {
          if ($null -eq $x) { continue }
          $n = if ($x -is [string]) { $x } else { [string]$x.rel }
          if ($n) { $ruleNames += $n }
        }
      }
      if ($ruleNames.Count -gt 0) {
        $shown = ($ruleNames | Select-Object -First 8) -join '、'
        $more = if ($ruleNames.Count -gt 8) { ' 等' } else { '' }
        $rulesInfo = ('ℹ 差异 {0} 件：{1}{2}' -f $ruleNames.Count, $shown, $more)
      } else { $rulesInfo = '✅ 一致' }
    } catch { $rulesInfo = 'ℹ 状态读不出' }
  }
  if ($hbSys -match '🔴') { $st += ' / ⚠心跳断档(离线?)' }
  # 1013 交叉断言：告警面说「今天完成」而数据面今天没上来 ⇒ 第 9 步（git 提交＋wb_up 上行）在收尾前被中断，
  # 成稿/链接表/台账还只在客户机本地。两面并排显示却各不判红＝静默失效（1013-10-13 示例企业D日批实测：
  # COMPLETE 行 11:58 写下、进程 12:01 被 zombie_watchdog 的 age>hardcap 硬杀，bundle 一天没上公司机，
  # 而看板一直绿）。判红只报不改，处置＝补跑第 9 步（wb_cmd 队列里跑 git 提交 + wb_up.ps1）。
  # 判据用 $completeToday（扫整份日志找今天的 COMPLETE 行）而不是 $st：末行被 ZOMBIE-KILLED 盖住时
  # $st 会退成「有活动」，正是今天这个形态。
  $commitDay = if ($commit.Length -ge 5) { $commit.Substring(0, 5) } else { '' }
  $todayCompact = Get-Date -Format 'MM-dd'
  if ($completeToday -and $commitDay -and $commitDay -ne $todayCompact) {
    $st += " / ❌告警完成但结果未回传(最近提交 $commitDay，今日无上行)"
  }
  [pscustomobject]@{
    机器 = $m; 状态 = $st; 心跳 = $hbSys; 用户道 = $hbUser; 今日完成 = $doneToday; 工作空间版本 = $wsVer
    最近提交 = $commit; 告警末行 = $alertLast; 汇总 = $view; 规则信息 = $rulesInfo
  }
})

$rows = @($companyRow) + @($rows)

$hdr = @"
# 发布状态汇总（公司机＋客户机）（$today 生成）

> 生成器＝``publish-pipeline\scripts\ops_status_board.ps1``（公司机计划任务 PublishCenter-OpsStatusBoard（旧名 WorkBuddy-OpsStatusBoard）每日 09:30 起每小时、全天重复，SYSTEM）。
> 数据源＝公司机台账 ``publish-pipeline\daily-run-log.json``＋Qoder 只读探针（``running_at``/``next_run_at``）＋客户机任务书第 9 步回传（git 裸仓＋告警拷件）＋心跳上行（1013：poller 每轮 PUT heartbeat[-user].json，🟢≤15min），本表只读不算账；目标更新包版本 ``$targetVer``。
> 公司行判据＝今日台账有没有记录；``running_at`` 挂着超 6h 标「僵尸标记」（1014 就是它空转整天）。当天业务完成态只认台账，不看 Qoder 的 lastRunStatus/lastDurationMs（1015 定论）。

| 机器 | 状态 | 心跳(SYSTEM道) | 用户道 | 今日完成 | 工作空间版本 | 最近提交 | 告警末行 | 汇总 | 规则信息 |
|---|---|---|---|---|---|---|---|---|---|
"@
$body = if ($rows.Count) { ($rows | ForEach-Object { '| {0} | {1} | {2} | {3} | {4} | {5} | {6} | {7} | {8} | {9} |' -f $_.机器, $_.状态, $_.心跳, $_.用户道, $_.今日完成, $_.工作空间版本, $_.最近提交, $_.告警末行, $_.汇总, $_.规则信息 }) -join "`n" } else { '| （暂无客户机登记）| - | - | - | - | - | - | - | - | - |' }
$md = $hdr + "`n" + $body + "`n"
$md += "`n> ℹ 规则信息：客户机通用规则与公司机不同属正常——客户机由用户远程控制，会按各自实际发布情况实时调整；本列只留痕差异文件名，不列风险、不算待办。`n"

$staleRows = @($rows | Where-Object { $_.汇总 -like '❌*' })
if ($staleRows.Count) {
  $md += ("> ⛔ 本轮有 {0} 台机器的只读镜像没同步上（{1}）——「汇总」列的成稿/链接表数字对它们不作数，先修镜像再看产物。" -f $staleRows.Count, (($staleRows | ForEach-Object { $_.机器 }) -join '、')) + "`n"
}
# 1130：默认落点改分层（1101 产物库改造）。本文件无企业前缀＝跨企业运营文档 ⇒ 进
# 产物库\文档\_运营\发布结果\<YYYY-MM>\，与 archive_products.py 的分类规则一致。
# 旧写法直接落 产物库\文档\ 根，每小时生成一份 ⇒ 落位门禁（selfcheck 1be）整点报红、
# 归档器每小时撞一次「目标已存在」（1130 实测 11:30 复现）。
$outDirUse = if ($OutDir) { $OutDir } else { Join-Path $root ('产物库\文档\_运营\发布结果\' + (Get-Date -Format 'yyyy-MM')) }
if (-not (Test-Path $outDirUse)) { New-Item -ItemType Directory -Force $outDirUse | Out-Null }
$outDaily = Join-Path $outDirUse ("客户机发布状态-{0}.md" -f (Get-Date -Format 'yyyyMMdd'))
Set-Content -Path $outDaily -Value $md -Encoding UTF8
$statusDir = $StatusDir
if (-not (Test-Path $statusDir)) { New-Item -ItemType Directory -Force $statusDir | Out-Null }
Copy-Item $outDaily (Join-Path $statusDir 'latest.md') -Force
Write-Host ("board written: {0} ({1} machine row(s))" -f $outDaily, $rows.Count)
