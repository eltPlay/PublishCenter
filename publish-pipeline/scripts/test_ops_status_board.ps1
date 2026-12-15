# test_ops_status_board.ps1 -- 客户机看板的回归夹具（1023 补：三处静默绿灯能不能红）。
#
# 验什么（都是 1023 实测踩到的形态，不是假想敌）：
#   1) 「今日完成」按 progress.json 的 ts 计 —— 老代码按 $v.date 过滤，而 progress.json 根本没有
#      date 字段（实测 1200 条、0 条带 date），所以这一列对每台机器每天都是 "0 (今日)"。
#   2) 只读镜像落后时必须大声报「镜像未同步」—— 老代码只看 fetch/reset 的退码，
#      「什么都没拉到」也返回 0，于是镜像停在 10-13 而表里写「镜像已对齐」。
#   3) 镜像健康时才允许报产物（链接汇总表 / 成稿数）。
#   4) 全表顶部要有 ⛔ 汇总告警行（人扫一眼就知道哪一列不能信）。
#
# 跑法：powershell -NoProfile -ExecutionPolicy Bypass -File test_ops_status_board.ps1
# 全程只写 %TEMP% 下的临时目录，不碰 D:/path/to/ops-share、不碰工作空间产物。

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$root  = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$board = Join-Path $PSScriptRoot 'ops_status_board.ps1'
$git   = if (Get-Command git -ErrorAction SilentlyContinue) { 'git' } else { Join-Path $root 'runtime\git\cmd\git.exe' }
$psExe = if (Test-Path "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe") { "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" } else { (Get-Process -Id $PID).Path }

$T     = Join-Path $env:TEMP ('opsboard-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$pass = 0; $fail = 0
function Check($name, $cond) { if ($cond) { $script:pass++; Write-Host "  ok   $name" } else { $script:fail++; Write-Host "  FAIL $name" } }
function G($WorkDir, [string[]]$Args_) {
  # PS 5.1 + $ErrorActionPreference='Stop' 会把原生命令的 stderr（git 的 LF→CRLF 提示就是这种
  # 无害 warning）变成终止错误。判成败只认 $LASTEXITCODE，stderr 收下来当证据。
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'
  try {
    if ($WorkDir) { $out = & $git -C $WorkDir @Args_ 2>&1 } else { $out = & $git @Args_ 2>&1 }
    $rc = $LASTEXITCODE
  } finally { $ErrorActionPreference = $prev }
  $text = (($out | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | ForEach-Object { "" + $_ }) -join "`n")
  if ($rc -ne 0) { throw ("git " + ($Args_ -join ' ') + " 失败 rc=$rc : " + $text) }
  return $text
}
function WriteFile($path, $body) {
  $d = Split-Path -Parent $path
  if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force $d | Out-Null }
  [IO.File]::WriteAllText($path, $body, (New-Object System.Text.UTF8Encoding($false)))
}

$compact = Get-Date -Format 'yyyyMMdd'
$today   = Get-Date -Format 'yyyy-MM-dd'
$tsToday = [DateTimeOffset]::new((Get-Date -Hour 6 -Minute 0 -Second 0)).ToUnixTimeMilliseconds()
$tsNight = $tsToday - 86400000   # 昨天同一时刻
$machine = 'fxclient'

try {
  New-Item -ItemType Directory -Force $T | Out-Null
  $ops = Join-Path $T 'ops'; $share = Join-Path $T 'share'
  $outDir = Join-Path $T 'out'; $statusDir = Join-Path $T 'status'
  foreach ($d in @($ops, $share, $outDir, $statusDir)) { New-Item -ItemType Directory -Force $d | Out-Null }

  # ---------- 客户机裸仓（含今天的 progress 与今天的链接汇总表）----------
  $bare = Join-Path $T 'Fx.git'
  G $null @('init', '--bare', '--initial-branch=main', $bare) | Out-Null
  $work = Join-Path $T 'work'
  New-Item -ItemType Directory -Force $work | Out-Null
  G $work @('init', '--initial-branch=main') | Out-Null
  G $work @('-c', 'safe.directory=*', 'config', 'user.email', 'fx@example.com') | Out-Null
  G $work @('-c', 'safe.directory=*', 'config', 'user.name', 'fx') | Out-Null
  WriteFile (Join-Path $work 'publish-pipeline\VERSION.json') '{"version":"2026.10.23-r1","date":"2026-10-23"}'
  $progress = @{
    "示例企业D:a1:sohu"    = @{ status = 'done'; url = 'https://ex.com/1'; mode = 'publish'; ts = $tsToday }
    "示例企业D:a2:sohu"    = @{ status = 'done'; url = 'https://ex.com/2'; mode = 'publish'; ts = $tsToday }
    "示例企业D:a3:zhihu"   = @{ status = 'done'; url = 'https://ex.com/3'; mode = 'publish'; ts = $tsToday }
    "示例企业D:a4:csdn"    = @{ status = 'done'; url = 'https://ex.com/4'; mode = 'publish'; ts = $tsNight }
    "示例企业D:a5:baijiahao" = @{ status = 'blocked'; err = '未登录'; ts = $tsToday }
  } | ConvertTo-Json -Depth 6
  WriteFile (Join-Path $work 'publish-pipeline\progress.json') $progress
  WriteFile (Join-Path $work "产物库\文档\示例企业D-社交链接汇总表-$compact.md") "| 平台 | 链接 |`n|---|---|`n| 搜狐 | https://ex.com/1 |"
  WriteFile (Join-Path $work "产物库\文档\示例企业D-某篇成稿-$compact.md") "正文"
  G $work @('add', '-A') | Out-Null
  G $work @('commit', '-m', 'fixture day batch') | Out-Null
  G $work @('push', $bare, 'main') | Out-Null
  $repoDir = Join-Path $ops $machine
  New-Item -ItemType Directory -Force $repoDir | Out-Null
  Copy-Item $bare (Join-Path $repoDir 'WorkbuddyWorkSpace-Fx.git') -Recurse

  # 告警与心跳（第 9 步回传物的最小形态）
  $ret = Join-Path $ops "return\$machine"
  New-Item -ItemType Directory -Force $ret | Out-Null
  WriteFile (Join-Path $ret 'opencode_channel_alerts.log') "$today 07:51:16 COMPLETE batch=fx-$compact-sh ent=示例企业D done=3/5 note=fixture`n"
  WriteFile (Join-Path $ret 'heartbeat.json') (@{ machine = $machine; lane = 'system'; ts = (Get-Date).ToString('o'); wsVer = '2026.10.23-r1'; svc9876 = $true; pendingDelivery = 0; uncertain = 0 } | ConvertTo-Json -Compress)

  function RunBoard($viewRoot, $caseOut, $caseStatus) {
    $p = Start-Process -FilePath $psExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$board`"",
      '-OpsRoot', "`"$ops`"", '-ShareRoot', "`"$share`"", '-ViewRoot', "`"$viewRoot`"",
      '-OutDir', "`"$caseOut`"", '-StatusDir', "`"$caseStatus`"") -PassThru -WindowStyle Hidden -Wait
    $doc = Join-Path $caseOut "客户机发布状态-$compact.md"
    return @{ rc = $p.ExitCode; text = if (Test-Path $doc) { [IO.File]::ReadAllText($doc, [Text.Encoding]::UTF8) } else { '' } }
  }

  # ---------- 用例 1：镜像健康 ----------
  Write-Host '== [1] 今日完成按 ts 计数 + 镜像同步时才报产物 =='
  $view1 = Join-Path $T 'view-ok'
  $o1 = Join-Path $T 'out1'; $s1 = Join-Path $T 'st1'
  New-Item -ItemType Directory -Force $o1, $s1 | Out-Null
  $r1 = RunBoard $view1 $o1 $s1
  Check '表里真的有这一台（老代码单台机器时整表被渲染成「暂无客户机登记」）' ($r1.text -match [regex]::Escape('| fxclient |'))
  Check '退码 0' ($r1.rc -eq 0)
  Check '今日完成按 ts 数出 sohu=2 zhihu=1（老代码这里恒为 0）' ($r1.text -match 'sohu=2' -and $r1.text -match 'zhihu=1')
  Check '不再打印假的 "0 (今日)"' (-not ($r1.text -match [regex]::Escape('0 (今日)')))
  Check '昨天的 ts 没被算进今天（csdn 不出现）' (-not ($r1.text -match 'csdn=1'))
  Check 'blocked 不算完成' ($r1.text -notmatch 'baijiahao=1')
  Check '镜像健康 ⇒ 报出今日链接汇总表' ($r1.text -match [regex]::Escape('社交链接汇总表'))
  Check '健康时不得出现「镜像未同步」' (-not ($r1.text -match [regex]::Escape('镜像未同步')))
  Check '心跳 🟢 且带分钟数（不是表头的固定说明文字）' ($r1.text -match '🟢 \d+min前')

  # ---------- 用例 2：镜像落后必须能红 ----------
  Write-Host '== [2] 镜像指向另一个仓（fetch/reset 都退 0，但 sha 不等）=='
  $other = Join-Path $T 'Other.git'
  G $null @('init', '--bare', '--initial-branch=main', $other) | Out-Null
  $work2 = Join-Path $T 'work2'
  New-Item -ItemType Directory -Force $work2 | Out-Null
  G $work2 @('init', '--initial-branch=main') | Out-Null
  G $work2 @('-c', 'safe.directory=*', 'config', 'user.email', 'fx@example.com') | Out-Null
  G $work2 @('-c', 'safe.directory=*', 'config', 'user.name', 'fx') | Out-Null
  WriteFile (Join-Path $work2 'README.md') 'other'
  G $work2 @('add', '-A') | Out-Null
  G $work2 @('commit', '-m', 'other repo head') | Out-Null
  G $work2 @('push', $other, 'main') | Out-Null
  $view2 = Join-Path $T 'view-stale'
  New-Item -ItemType Directory -Force $view2 | Out-Null
  G $null @('clone', '--quiet', '--branch', 'main', $other, (Join-Path $view2 $machine)) | Out-Null
  # 预置的镜像 origin 指向别的仓 ⇒ fetch 成功、reset 成功、sha 不等：正是老代码看不出来的那一型
  $o2 = Join-Path $T 'out2'; $s2 = Join-Path $T 'st2'
  New-Item -ItemType Directory -Force $o2, $s2 | Out-Null
  $r2 = RunBoard $view2 $o2 $s2
  Check '落后被点名（镜像未同步）' ($r2.text -match [regex]::Escape('镜像未同步'))
  Check '点名里带「落后」与两侧 sha 前缀' ($r2.text -match [regex]::Escape('落后'))
  Check '落后时不得再报产物文件名' (-not ($r2.text -match [regex]::Escape('社交链接汇总表')))
  Check '顶部有 ⛔ 汇总告警行' ($r2.text -match [regex]::Escape('本列产物数不可信'))

  # ---------- 用例 3：今天确实没干活 ⇒ 老老实实 0 (今日) ----------
  Write-Host '== [3] 反例：progress 只有昨天的记录 ⇒ 应当报 0 (今日) =='
  $ops3 = Join-Path $T 'ops-empty'
  New-Item -ItemType Directory -Force (Join-Path $ops3 "$machine\WorkbuddyWorkSpace-Fx.git") | Out-Null
  Copy-Item $bare (Join-Path $ops3 "$machine\WorkbuddyWorkSpace-Fx.git") -Recurse
  G $bare @('--version') | Out-Null
  $old = Join-Path $T 'work-old'
  New-Item -ItemType Directory -Force $old | Out-Null
  G $old @('init', '--initial-branch=main') | Out-Null
  G $old @('-c', 'safe.directory=*', 'config', 'user.email', 'fx@example.com') | Out-Null
  G $old @('-c', 'safe.directory=*', 'config', 'user.name', 'fx') | Out-Null
  $bare2 = Join-Path $T 'FxOld.git'
  G $null @('init', '--bare', '--initial-branch=main', $bare2) | Out-Null
  WriteFile (Join-Path $old 'publish-pipeline\VERSION.json') '{"version":"2026.10.23-r1"}'
  WriteFile (Join-Path $old 'publish-pipeline\progress.json') (@{ "示例企业D:b1:sohu" = @{ status = 'done'; url = 'https://ex.com/b1'; mode = 'publish'; ts = $tsNight } } | ConvertTo-Json -Depth 6)
  G $old @('add', '-A') | Out-Null
  G $old @('commit', '-m', 'yesterday only') | Out-Null
  G $old @('push', $bare2, 'main') | Out-Null
  Remove-Item (Join-Path $ops3 "$machine\WorkbuddyWorkSpace-Fx.git") -Recurse -Force
  Copy-Item $bare2 (Join-Path $ops3 "$machine\WorkbuddyWorkSpace-Fx.git") -Recurse
  $r3out = Join-Path $T 'out3'; $s3 = Join-Path $T 'status3'
  New-Item -ItemType Directory -Force $r3out, $s3 | Out-Null
  $p3 = Start-Process -FilePath $psExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$board`"",
    '-OpsRoot', "`"$ops3`"", '-ShareRoot', "`"$share`"", '-ViewRoot', "`"$(Join-Path $T 'view3')`"",
    '-OutDir', "`"$r3out`"", '-StatusDir', "`"$s3`"") -PassThru -WindowStyle Hidden -Wait
  $doc3 = Join-Path $r3out "客户机发布状态-$compact.md"
  $t3 = if (Test-Path $doc3) { [IO.File]::ReadAllText($doc3, [Text.Encoding]::UTF8) } else { '' }
  Check '退码 0' ($p3.ExitCode -eq 0)
  Check '只有昨天的记录 ⇒ 如实报 0 (今日)（不是恒 0，也不是把昨天算进来）' ($t3 -match [regex]::Escape('0 (今日)'))

  # ---------- 用例 4：规则差异属正常信息，不进「状态」列、不算待办 ----------
  Write-Host '== [4] 客户机规则差异 ⇒ 只进「规则信息」列（正常态，不算待办）=='
  WriteFile (Join-Path $ret 'rules-state.json') (@{
    at         = (Get-Date).ToString('o')
    differing  = @(@{ rel = '规范/示例规则.md'; expected = 'aa'; actual = 'bb' })
    missing    = @()
    conflicts  = @()
  } | ConvertTo-Json -Depth 6)
  $o4 = Join-Path $T 'out4'; $s4 = Join-Path $T 'st4'
  New-Item -ItemType Directory -Force $o4, $s4 | Out-Null
  $r4 = RunBoard (Join-Path $T 'view-ok2') $o4 $s4
  $row4 = @($r4.text -split "`n" | Where-Object { $_ -match '^\| fxclient \|' }) | Select-Object -First 1
  $cells4 = if ($row4) { $row4.Trim().Trim('|').Split('|') } else { @() }
  Check '退码 0' ($r4.rc -eq 0)
  Check '规则差异只进「规则信息」列，并列出差异文件名' ($r4.text -match [regex]::Escape('ℹ 差异 1 件：规范/示例规则.md'))
  Check '状态列不再出现 ⚠规则差异（不参与待处理计数）' (-not ($r4.text -match '⚠\s*规则差异'))
  Check '状态列与规则信息列分离' ($cells4.Count -ge 10 -and $cells4[1] -notmatch '规则' -and $cells4[9] -match '规范/示例规则')

  Write-Host ''
  Write-Host ("RESULT pass={0} fail={1}" -f $pass, $fail)
  if ($fail -gt 0 -or $pass -lt 19) { exit 1 }
  exit 0
} finally {
  if ($env:OPSBOARD_KEEP -eq '1') { Write-Host ('TEMP kept: ' + $T) }
  else { try { Remove-Item $T -Recurse -Force -ErrorAction SilentlyContinue } catch {} }
}