# sync_opencode_config.ps1 —— OpenCode 客户端全局配置：正本 <-> 部署点 同步
#
# 正本  （入 git / 随整体包 / 随 U 盘）：publish-pipeline\opencode-client-config\
# 部署点（OpenCode 实际读取的位置）    ：%USERPROFILE%\.config\opencode\
# 现役配置文件：本机 OpenChamber＝opencode.json；客户机桌面版暂仍用 opencode.jsonc（未迁移）。
# 沿革：旧桌面客户端的 opencode.jsonc 已于 1017 退役为 opencode.jsonc.legacy-20261017，
#       默认值保留 jsonc 只为客户机兼容；本机 -Apply/-Export/-Diff 传 -ConfigFile opencode.json。
#
# 用法（三选一）：
#   -Apply   正本 -> 部署点（新机复现；覆盖前把原文件留底为 <名字>.bak-<时间戳>）
#   -Export  部署点 -> 正本（本机改过配置后回写，好让包 / U 盘带得上）
#   -Diff    只比较、不写任何文件（漂移检查）
#
# 不收什么：node_modules（148 MB 依赖，新机 npm install 重建）、*.bak-*、service.json
# 本文件必须存为 UTF-8 with BOM：PS 5.1 会把无 BOM 的 UTF-8 按 GBK 读，中文字面量会吃坏语法。

param(
  [switch]$Apply,
  [switch]$Export,
  [switch]$Diff,
  [string]$ConfigFile = 'opencode.jsonc'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# 正本在工作空间内：本脚本位于 publish-pipeline\scripts\，向上反推两层到工作空间根，不写死盘符。
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$master = Join-Path $repoRoot 'publish-pipeline\opencode-client-config'
$deploy = Join-Path $env:USERPROFILE '.config\opencode'
# MCP 段的合并器（1111）：配置文件不整份覆盖，保留目标机自己的 mcp。
$nodeExe = Join-Path $repoRoot 'runtime\node\node.exe'
$resolver = Join-Path $repoRoot 'publish-pipeline\scripts\resolve_mcp.js'

# 纳入同步的条目（相对路径）。node_modules 一律排除。
$items = @($ConfigFile, 'cli.json', 'AGENTS.md', 'package.json', 'package-lock.json',
  'agents', 'commands', 'skills')

function Get-RelList([string]$base) {
  $out = New-Object System.Collections.ArrayList
  foreach ($it in $items) {
    $p = Join-Path $base $it
    if (-not (Test-Path -LiteralPath $p)) { continue }
    if ((Get-Item -LiteralPath $p).PSIsContainer) {
      Get-ChildItem -LiteralPath $p -Recurse -File -Force |
        Where-Object { $_.FullName -notmatch '\\(node_modules|\.git)\\' } |
        ForEach-Object { [void]$out.Add($_.FullName.Substring($base.Length + 1)) }
    }
    else {
      [void]$out.Add($it)
    }
  }
  return $out
}

# 用 .NET 算 MD5，不用 Get-FileHash：cmdlet 依赖模块加载，而从 pwsh7 会话经 cmd 调 PS 5.1 时
# PSModulePath 会被继承污染、Utility 模块解析失败（0926 实测：Get-FileHash CommandNotFound）。
# ⚠ 比对是**行尾无关**的（0929 定）：正本是 CRLF，部署点里 cli.json 等由 OpenCode 运行时以 LF 写回，
#   按字节算就会永远报「内容不同」（0929 实测 -Diff 报差 8 个文件，CR 计数与字节差逐一对上＝纯行尾差、
#   无真实内容漂移）。做法＝字节按 Latin-1(codepage 28591) 取文本（字节↔字符 1:1，不做任何编码解释，
#   非 UTF-8 内容也不会被吃坏）→ CRLF 归一成 LF → 再算哈希；BOM、空格、真实内容改动仍逐字节参与比对。
#   -Diff 与 -Apply/-Export 的「相同则跳过」判断共用本函数，改这一处两边同时生效。
# ⚠ 不要用 -Apply 把部署点强刷成 CRLF 来「修数据」：运行时下次写回仍是 LF，只会反复漂回；只修比对。
function Get-Md5([string]$path) {
  $latin1 = [System.Text.Encoding]::GetEncoding(28591)
  $text = $latin1.GetString([IO.File]::ReadAllBytes($path)).Replace("`r`n", "`n")
  $md5 = [System.Security.Cryptography.MD5]::Create()
  try { return [BitConverter]::ToString($md5.ComputeHash($latin1.GetBytes($text))) }
  finally { $md5.Dispose() }
}

function Get-Map([string]$base) {
  $map = @{}
  foreach ($rel in (Get-RelList $base)) {
    $map[$rel] = Get-Md5 (Join-Path $base $rel)
  }
  return $map
}

if (-not $Apply -and -not $Export -and -not $Diff) {
  Write-Host '用法：sync_opencode_config.ps1 -Apply | -Export | -Diff [-ConfigFile opencode.json]'
  Write-Host '  -Apply   正本 -> 部署点（新机复现）'
  Write-Host '  -Export  部署点 -> 正本（回写，好让包/U 盘带上）'
  Write-Host '  -Diff    只比较，不写文件'
  exit 1
}

Write-Output "正本  : $master"
Write-Output "部署点: $deploy"
Write-Output ''

$mm = Get-Map $master
$dm = Get-Map $deploy
$onlyMaster = @($mm.Keys | Where-Object { -not $dm.ContainsKey($_) } | Sort-Object)
$onlyDeploy = @($dm.Keys | Where-Object { -not $mm.ContainsKey($_) } | Sort-Object)
$differ = @($mm.Keys | Where-Object { $dm.ContainsKey($_) -and $mm[$_] -ne $dm[$_] } | Sort-Object)
$same = ($mm.Count - $onlyMaster.Count - $differ.Count)

if ($Diff) {
  Write-Output "一致 $same 个 ｜ 仅正本有 $($onlyMaster.Count) 个 ｜ 仅部署点有 $($onlyDeploy.Count) 个 ｜ 内容不同 $($differ.Count) 个"
  if ($onlyMaster.Count) { Write-Output "`n[仅正本有]"; $onlyMaster | ForEach-Object { "  + $_" } }
  if ($onlyDeploy.Count) { Write-Output "`n[仅部署点有]"; $onlyDeploy | ForEach-Object { "  - $_" } }
  if ($differ.Count) { Write-Output "`n[内容不同]"; $differ | ForEach-Object { "  ~ $_" } }
  if (-not $onlyMaster.Count -and -not $onlyDeploy.Count -and -not $differ.Count) { Write-Output '两边完全一致。' }
  exit 0
}

$from = if ($Apply) { $master } else { $deploy }
$to = if ($Apply) { $deploy } else { $master }
$fromLabel = if ($Apply) { '正本 -> 部署点' } else { '部署点 -> 正本' }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$copied = 0
$backedUp = 0

foreach ($rel in (Get-RelList $from)) {
  $src = Join-Path $from $rel
  $dst = Join-Path $to $rel
  $dir = Split-Path -Parent $dst
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $bakPath = $null
  if (Test-Path -LiteralPath $dst) {
    if ((Get-Md5 $src) -eq (Get-Md5 $dst)) { continue }
    $bakPath = "$dst.bak-$stamp"
    Copy-Item -LiteralPath $dst -Destination $bakPath -Force
    $backedUp++
  }
  if ($rel -eq $ConfigFile) {
    # MCP 段是机器本地的（依赖/凭据/角色各机不同）：同步不搬它，否则每次 Apply 都把目标机调好的那份冲掉
    # （1111 实测的回归通道）。合并逻辑唯一实现＝resolve_mcp.js，别在这里再写一份 JSONC 处理。
    $out = & $nodeExe $resolver --preserve-mcp-into $dst --from $src 2>&1
    if ($LASTEXITCODE -ne 0) { throw "MCP 保留合并失败：$rel — $out" }
    if ("$out" -match ': same') {
      if ($bakPath) { Remove-Item -LiteralPath $bakPath -Force -ErrorAction SilentlyContinue; $backedUp-- }
      continue
    }
    Write-Output "  $out"
  } else {
    Copy-Item -LiteralPath $src -Destination $dst -Force
  }
  $copied++
}

Write-Output "$fromLabel：写入 $copied 个（其中留底 $backedUp 个 .bak-$stamp）"
if ($Apply) {
  Write-Output ''
  Write-Output 'Apply 之后还要手工做三件事（见正本 README 第四节）：'
  Write-Output '  1) 在部署点跑 npm install（装插件依赖）'
  Write-Output '  2) 若工作空间不在原路径，改当前配置文件（-ConfigFile）里 handoff-on-compact 的绝对路径'
  Write-Output '  3) 配凭据：桌面版连 provider；（1019 起生图走机器级 skill qianwen-image-generation，key 落配置目录 .env 的 DASHSCOPE_API_KEY）'
  Write-Output '  4) 生成 MCP：runtime\node\node.exe publish-pipeline\scripts\resolve_mcp.js（缺依赖先 --install）——正本不带 mcp 段，它按本机能力现生成'
}
