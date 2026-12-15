// render_usb_refresh_report.js —— 把 usb_full_refresh.ps1 写的 run_stats.json 渲染成交付报表。
//
// 为什么报表要单独一个 JS、而不是在 PowerShell 里直接写：
//   本仓的硬规矩是 `.ps1` 源码只许纯 ASCII（PS 5.1 按控制台代码页 936/GBK 读源码，中文字面量轻则乱码、
//   重则吃掉引号让整个文件语法报错——0923 连踩两次，现由 selfcheck「9b」把门）。而这份报表**通体是中文**，
//   所以脚本只出数据、中文落点全在这儿（JS 按 UTF-8 读，没有那个坑）。
// ⚠ 读 stats 必须先剥 BOM：`Set-Content -Encoding UTF8`（PS 5.1）写的文件带 \uFEFF，
//   JSON.parse 不剥就直接抛——0923 asset_mirror_manifest.json 就是这么被误报成「从未镜像过」的。
//
// 用法：runtime\\node\\node.exe publish-pipeline\\scripts\\render_usb_refresh_report.js <run_stats.json>
// 落点：mode=dryrun 落在 stats 同目录（不污染产物库）；正式跑落 paths.reportDir/<reportPrefix>YYYYMMDD.md。
'use strict';
const fs = require('fs');
const path = require('path');

const statsPath = process.argv[2];
if (!statsPath) { console.error('usage: render_usb_refresh_report.js <run_stats.json>'); process.exit(2); }

const raw = fs.readFileSync(statsPath, 'utf8').replace(/^\uFEFF/, '');
const S = JSON.parse(raw);

const gb = (n) => (Number(n || 0) / 1024 ** 3);
const fgb = (n) => gb(n).toFixed(2);
const dash = (v) => (v === undefined || v === null || v === '' ? '-' : String(v));
const arr = (v) => (Array.isArray(v) ? v : (v ? [v] : []));
const d = new Date();
const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;

const L = [];
L.push(`# U 盘全刷交接 - ${dash(S.at)}`);
L.push('');
L.push(`本轮模式：**${S.mode === 'dryrun' ? 'DryRun（只读定性，盘上一个字节都没动）' : (S.mode === 'aborted' ? '正式跑·**中途掉盘中止**' : '正式跑')}**`);
L.push('');
L.push('跑法：`publish-pipeline\\scripts\\usb_full_refresh.ps1`（一次性任务，用户点名当晚 20:00 跑一回，**不是每日自动**）。');
L.push('介质两侧都由 git remote 反推：暂存位＝`backup` 远端的上两级，目标盘＝`usb` 远端的上两级。');
L.push('');

L.push('## 前置闸');
L.push('');
const g = S.gates || {};
L.push(`- U 盘在位：${dash(g.stickPresent)}；健康度 ${dash(g.health)}；剩余 ${dash(g.freeGb)} GB`);
L.push(`- 发布批次空闲：${dash(g.publishIdle)}（判据＝auth-state 锁 + profiles 心跳，正本在 lib/publock.js / lib/heartbeat.js）`);
L.push(`- 整体包取号：若本轮重打将取 ${dash(S.nextVersion)}（是否重打看阶段 1 的 package decision；本机取号只看本机，所以额外扫了盘上已有的 V 号防撞）`);
L.push(`- 暂存位：${dash(S.stageRoot)}`);
L.push(`- 目标盘：${dash(S.usbRoot)}`);
const blockers = arr(S.blockers);
if (blockers.length) {
  L.push('');
  L.push('**闸门拦下的项**（正式跑会在这一节直接退出、不动盘）：');
  blockers.forEach((b) => L.push(`- ${b}`));
}
L.push('');

L.push('## 阶段 1 · 把本机刷进暂存位');
L.push('');
L.push('| 格子 | 做法 | 结果 |');
L.push('|---|---|---|');
const stage = arr(S.stage);
if (!stage.length) L.push('| （无） | - | - |');
stage.forEach((s) => L.push(`| ${dash(s.folder)} | ${dash(s.mode)} | ${dash(s.notes).replace(/\|/g, '/')} |`));
L.push('');
L.push('> `passthrough` 那格按口径**没重建**（MiniMaxCode 迁移包的生成器不在仓里，那份包的 manifest 写的是便携机 1012 建的）；`skip` 那格两侧都不动。');
L.push('');

L.push('## 阶段 2 · 推之前先判方向');
L.push('');
const t = S.totals || {};
L.push(`- 计划推送：**${dash(t.files)} 件 / ${fgb(t.bytes)} GB**`);
const newer = arr(S.newerOnStick);
L.push(`- **盘上比暂存位新、本次不动：${newer.length} 件**（这块盘是活目标，便携机也在写；盖之前得有人判一次）`);
(arr(S.stampSynced) || []).forEach((x) => {
  if (Number(x.n) > 0 || Number(x.onlyOnStick) > 0) {
    L.push(`- ${dash(x.folder)}：大小与时间都一致的 ${dash(x.n)} 件按「已同步」跳过；盘上有、暂存位没有的 ${dash(x.onlyOnStick)} 件**只报告不删**`);
  }
});
L.push('');
if (newer.length) {
  L.push('| 格子 | 相对路径 | 盘上大小 | 盘上时间(UTC) | 暂存大小 |');
  L.push('|---|---|---|---|---|');
  newer.slice(0, 60).forEach((x) => L.push(`| ${dash(x.folder)} | ${dash(x.rel)} | ${dash(x.stickSize)} | ${dash(x.stickMt)} | ${dash(x.stageSize)} |`));
  if (newer.length > 60) L.push(`| … | 其余 ${newer.length - 60} 件见 ${statsPath} | | | |`);
  L.push('');
}

L.push('## 阶段 3 · 推盘');
L.push('');
const gp = S.gitPush || {};
const pu = S.push || {};
const fa = S.failures || {};
const hm = arr(fa.hashMismatch);
const io = arr(fa.ioErrors);
if (Object.keys(gp).length) {
  L.push(`- git 历史层（remote \`usb\`）：**${dash(gp.line)}**；分支 ${dash(gp.branch)}，本地 HEAD ${dash(gp.head)}`);
  L.push('  - 判据只看这条比对，push 输出里 `failed to write commit-graph` 那类是 exFAT 缓存噪音（1008 定论：裸库已关 gc.writeCommitGraph）');
}
if (Object.keys(pu).length) {
  L.push(`- 文件层：本轮实拷 **${dash(pu.copied)} 件**，分 ${dash(pu.batches)} 批（每批 ${dash(pu.batchMax)} 件，批前复查在位），md5 读回不符 ${hm.length} 件，拷贝/读回报错 ${io.length} 件`);
  L.push(`- 每个拷过去的件都**读回算 md5**；大于 ${dash((S.limits || {}).bigFileMb)} MB 的连读两次、两次一致才算写过（1013 实测同一个文件三处三个哈希）`);
}
if (hm.length) {
  L.push('');
  L.push('### 读回不符（这些**不算已备份**，插回后重跑同命令即续）');
  hm.forEach((x) => L.push(`- ${x}`));
}
if (io.length) {
  L.push('');
  L.push('### 拷贝/读回报错');
  io.forEach((x) => L.push(`- ${x}`));
}
L.push('');

L.push('## 阶段 4 · 判据与残留');
L.push('');
L.push('- **不弹卷**：这块盘可能正被别的会话用，跑完不拔、不 eject。');
L.push('- 裸仓在介质根的 `git\\` 一层（1016 布局），**永不整目录镜像它**，历史只走 `git push <publishcenter.usbPath>`。');
if (S.paths) L.push(`- 断点文件：${dash(S.paths.checkpoint)}（重跑自动续，\`-Restart\` 才无视）`);
if (S.paths) L.push(`- 运行日志：${dash(S.paths.log)}`);
L.push('- ⚠ `selfcheck`「9 / 9b」测的是 **D: 暂存位**，它绿**不等于盘已备份**；盘新不新只看上面那条 usb HEAD 比对与 md5 读回结果。');
L.push('');

L.push('## 缺资料清单（要把它变成天天能自动判的东西，得先补这些）');
L.push('');
L.push('- **MiniMaxCode 迁移包的生成器**：仓里没有（`grep minimaxcode-migration` 只命中会话库备份）。有 `build_minimax_package.py` 才能把这格也纳入刷新，否则永远只能原样推。');
L.push('- **盘上更新件的归属**：上面那张「不动」表里，谁写的、要不要拉回本机，只能人判——脚本一律不盖。');
if (newer.length) L.push('- 本次有 ' + newer.length + ' 件这类残留，建议要么拉回本机、要么在暂存位重做，别让它长期两侧各一份。');
L.push('');

let outPath;
if (S.mode === 'dryrun' || !(S.paths && S.paths.reportDir)) {
  outPath = path.join(path.dirname(statsPath), `report_dryrun_${ymd}.md`);
} else {
  fs.mkdirSync(S.paths.reportDir, { recursive: true });
  outPath = path.join(S.paths.reportDir, `${S.paths.reportPrefix || 'U盘全刷交接-'}${ymd}.md`);
}

// 1106：同一天跑两轮是合法形态（换盘那轮改完说明件立刻重跑了一次），而旧写法**整份重写**
// 当天那本报告，第二次直接把人和 agent 追加的叙述盖掉（实测 −45/+12 行，只能回 git 里 restore）。
// 规则：自动段永远在文件开头；人写的东西放在 HUMAN_MARK 之后就被原样续写；
// **没有标记**却比自动段多出小节的老报告一律不覆盖，本轮改写到带时刻的旁路文件并报 WARN。
const HUMAN_MARK = '<!-- 人工段：以下由人或 agent 追加，脚本重写时原样保留 -->';
const autoHeads = L.filter((x) => /^## /.test(x)).length;
let human = '';
let oldHeads = null;
try {
  if (fs.existsSync(outPath)) {
    const oldRaw = fs.readFileSync(outPath, 'utf8');
    const at = oldRaw.indexOf(HUMAN_MARK);
    if (at >= 0) human = oldRaw.slice(at).replace(/\r\n/g, '\n').replace(/\n/g, '\r\n').replace(/\s+$/, '');
    oldHeads = (oldRaw.match(/^## /gm) || []).length;
  }
} catch (e) {
  console.log(`[WARN] 读旧报告失败（本轮只写自动段）：${e.message}`);
}
let finalPath = outPath;
if (!human && oldHeads !== null && oldHeads > autoHeads) {
  const hhmmss = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
  finalPath = outPath.replace(/\.md$/, `-${hhmmss}.md`);
  console.log(`[WARN] 当天报告里有**没打保留标记**的额外小节（老报告 ${oldHeads} 个 ## ＞ 自动段 ${autoHeads} 个）` +
    `——本轮改写到 ${path.basename(finalPath)}，没有覆盖原文件；把这一行加到你追加内容之前，当天正本才会继续更新：${HUMAN_MARK}`);
}
fs.writeFileSync(finalPath, L.join('\r\n') + '\r\n' + (human ? human + '\r\n' : ''), 'utf8');
if (human) console.log(`[OK] 人工段原样保留：${(human.match(/\r\n/g) || []).length + 1} 行（标记＝${HUMAN_MARK}）`);
console.log(`[OK] report written: ${finalPath}`);
