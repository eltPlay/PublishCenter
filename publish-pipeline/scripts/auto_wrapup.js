#!/usr/bin/env node
// auto_wrapup.js — 示例企业D机「机器级收尾哨兵」（1113 立；1113 用户定＝按需手动跑，不挂常驻任务——
//   会话自己收尾，遗留堆了/⚠️ 常亮时再跑；要自动兜底＝install_wrapup_task.ps1 注册 PublishCenter-Wrapup-ExampleD 每日 23:30）
//
// 为什么立：会话（创作班 00:30／发布班 06:00／交互班）结束后没人跑 wrapup 的提交指令，
//   遗留直接堆进 git 工作区——1113 实测堆到 429 个脏文件、最老未提交件 10-17，OpenChamber
//   头部 ⚠️（＝checkout 有未提交改动）常驻。wrapup.py 的「绝不自动提交」是为公司机多会话
//   并行设计（自动 add 会带走别人半成品）；本机＝单机单班、无远端，且阈值（6h）比最长班次
//   （发布班约 3h）宽 ⇒ 超龄遗留必属已结束会话，机器代提交是安全的。细则登记在
//   AGENTS.md「本机定位」节；判龄复用 check_dirty_age.js（同源正本），这里不抄第二份。
//
// 三段职责（幂等；重复跑不产生空提交）：
//   [G] 本机定位守卫：公司包/rules 车道把 AGENTS.md 整份盖回时（1111/1112/1113 三天三连），
//       从 HEAD 机械合回「## 本机定位」节＋五账号矩阵划界 bullet；锚点断言不符＝只报不写。
//   [C] 代码/规则遗留（> --hours，默认 6h）→ 一笔 chore(wrapup) 提交（显式路径，禁 add -A）。
//   [P] 产物/数据遗留（> --product-hours，默认 24h）→ 另一笔 chore(wrapup) 提交。
//   删除（' D'）与改名一律不自动碰——只进日志「待人工」清单（收尾三笔的边界仍归会话/人）。
//
// 明确不做：不升 VERSION/CHANGELOG（本机版本号＝已装包版本，派生归公司机）、不 push（本机无远端）、
//   不动阈值内的文件（可能是正在跑的会话）、不删任何文件。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\auto_wrapup.js                 # 全流程
//   ... --guard-only                                                             # 只做 [G]（手动收尾时先跑）
//   ... --dry-run                                                                # 只报将做什么，不写不提交
//   ... --hours 6 --product-hours 24 [--root <dir>]
// 退出码：0=正常（含「无遗留」） 1=出错（锚点缺失/git 失败） 3=忙跳过（index.lock）。
// 日志：临时文件\auto-wrapup.log（追加，UTF-8）。

'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { execFile } = require('child_process');

const HERE = __dirname;                       // publish-pipeline/scripts
const ROOT_DEFAULT = path.resolve(HERE, '..', '..');
const age = require('./check_dirty_age.js');  // 判龄正本：parseStatus / isCode / ageHours

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = (n) => process.argv.includes(n);

const ROOT = path.resolve(arg('--root', ROOT_DEFAULT));
const HOURS = Number(arg('--hours', '6'));
const PRODUCT_HOURS = Number(arg('--product-hours', '24'));
const DRY = has('--dry-run');
const GUARD_ONLY = has('--guard-only');
const LOG_FILE = path.join(ROOT, '临时文件', 'auto-wrapup.log');

function log(line) {
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const text = `[${stamp}] ${line}`;
  console.log(text);
  try { fs.appendFileSync(LOG_FILE, text + '\r\n', 'utf8'); } catch (_) { /* 日志写不进不阻断主流程 */ }
}

function git(args, opt = {}) {
  return execFileSync('git', ['-C', ROOT].concat(args), Object.assign({ encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, opt));
}

// ---------- [G] 本机定位守卫 ----------
// 两段机械合并，锚点全部断言 count==1，任何一条不符就整段跳过（宁可留给会话/人，不写半截）。
function guardAgentsMd() {
  let head;
  try { head = git(['show', 'HEAD:AGENTS.md']); } catch (e) { log('G: HEAD:AGENTS.md 读不到，跳过守卫：' + e.message); return false; }
  const wtPath = path.join(ROOT, 'AGENTS.md');
  if (!fs.existsSync(wtPath)) { log('G: 工作区没有 AGENTS.md，跳过守卫'); return false; }
  let wt = fs.readFileSync(wtPath, 'utf8');
  if (!head.includes('## 本机定位')) { log('G: HEAD 也没有本机定位节（公司机口径？），跳过守卫'); return false; }

  // 1) 整节提取（逐行：标题行→下一个「## 」前；别用 \n?$ 正则会截到第一个行尾——1113 实测翻车过一次）
  const extract = (text) => {
    const lines = text.split(/\r?\n/);
    const s = lines.findIndex((l) => l.startsWith('## 本机定位'));
    if (s < 0) return null;
    let e = s + 1;
    while (e < lines.length && !lines[e].startsWith('## ')) e++;
    while (e - 1 > s && lines[e - 1].trim() === '') e--; // 去尾部空行
    return lines.slice(s, e);
  };
  const headSec = extract(head);
  const wtSec = extract(wt);
  if (!headSec) { log('G: 锚点失配（HEAD 本机定位节切不出），跳过守卫'); return; }
  if (wtSec) {
    const headSet = new Set(headSec);
    const allInHead = wtSec.every((l) => headSet.has(l));
    if (wtSec.length >= headSec.length || !allInHead) { log('G: 本机定位节在位' + (allInHead ? '' : '（与 HEAD 有差异＝本机新改动，守卫不动）') + '，无需合回'); return false; }
    // 工作区节是 HEAD 节的真子集＝上次恢复被截断（1113 症状）→ 整节换成 HEAD 版
    log('G: 本机定位节被截断（工作区 ' + wtSec.length + ' 行 ⊂ HEAD ' + headSec.length + ' 行），整节合回');
    if (DRY) return false;
    const wtLines = wt.split(/\r?\n/);
    const s = wtLines.findIndex((l) => l.startsWith('## 本机定位'));
    let e = s + 1;
    while (e < wtLines.length && !wtLines[e].startsWith('## ')) e++;
    wtLines.splice(s, e - s, ...headSec, ''); // 末尾补一个空行：下一节标题前必须留行距
    const nl = wt.includes('\r\n') ? '\r\n' : '\n';
    const tmp0 = wtPath + '.wrapup-tmp';
    fs.writeFileSync(tmp0, wtLines.join(nl), 'utf8');
    fs.renameSync(tmp0, wtPath);
    return true;
  }

  const section = headSec.join('\n');

  // 2) 五账号矩阵 bullet：工作区若是公司长版 bullet 且 HEAD 是本机划界版 → 整行换回
  const wtBullet = wt.match(/^- \*\*示例企业A顺企五账号矩阵（1029 起）\*\*[^\n]*$/m);
  const headBullet = (head.match(/^- \*\*示例企业A顺企五账号矩阵／示例企业B官媒链＝非本机[^\n]*$/m) || [null])[0];
  if (wtBullet && !headBullet) { log('G: 工作区有公司版矩阵 bullet，但 HEAD 没有划界版，跳过守卫（留给会话）'); return false; }

  const anchor = '## 产物输出规则（重要）';
  const cnt = wt.split(anchor).length - 1;
  if (cnt !== 1) { log('G: 插入锚点「' + anchor + '」命中 ' + cnt + ' 次（应为 1），跳过守卫'); return false; }

  let merged = wt.replace(anchor, section + '\n\n' + anchor);
  if (wtBullet && headBullet) merged = merged.replace(wtBullet[0], headBullet);
  if (merged === wt) { log('G: 合并后无变化，跳过'); return false; }

  if (DRY) { log('G: [dry-run] 将合回本机定位节' + (wtBullet ? '＋矩阵划界 bullet' : '')); return false; }
  const tmp = wtPath + '.wrapup-tmp';
  fs.writeFileSync(tmp, merged, 'utf8');
  fs.renameSync(tmp, wtPath);
  log('G: 已合回本机定位节' + (wtBullet ? '＋矩阵划界 bullet' : '') + '（来源 HEAD，包盖回三连后的机械恢复）');
  return true;
}

// ---------- [C]/[P] 遗留提交 ----------
function expandDir(p) {
  // git status 把未跟踪目录折叠成一条「dir/」——必须展开成逐文件，否则判龄拿到的是目录 mtime（1113 夹具实测漏判）
  try {
    const out = git(['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '--', p], { encoding: 'utf8' });
    return out.split('\n').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
  } catch (_) { return [p]; }
}

function splitStale(rows) {
  const codeStale = [], prodStale = [], manual = [];
  const seen = new Set();
  const push = (list, p) => { if (!seen.has(p)) { seen.add(p); list.push(p); } };
  for (let r of rows) {
    let st = r.status;
    let paths = [r.path];
    if (st === '??' && r.path.endsWith('/')) paths = expandDir(r.path);
    for (const p of paths) {
      const st2 = st;
      if (st2.startsWith('R') || st2.startsWith('C') || st2.includes('->')) { manual.push(st2 + ' ' + p); continue; }
      if (st2 === ' D' || st2 === 'D ') { manual.push(st2 + ' ' + p); continue; } // 删除不自动碰
      const a = age.ageHours(ROOT, p);
      if (a == null) { manual.push(st2 + ' ' + p + '（stat 不到）'); continue; }
      if (age.isCode(p)) { if (a >= HOURS) push(codeStale, p); }
      else { if (a >= PRODUCT_HOURS) push(prodStale, p); }
    }
  }
  return { codeStale, prodStale, manual };
}

function commitPaths(files, message) {
  if (!files.length) return true;
  if (DRY) { log(`[dry-run] 将提交 ${files.length} 件：${message}`); return true; }
  try {
    // 显式路径分块 add（禁 add -A）；pathspec-from-file+NUL 免引号/长度坑
    for (let i = 0; i < files.length; i += 80) {
      const chunk = files.slice(i, i + 80);
      const listDir = path.join(ROOT, '临时文件');
      fs.mkdirSync(listDir, { recursive: true }); // 夹具/新机可能没有该目录（1113 夹具实测 ENOENT）
      const listFile = path.join(listDir, '_wrapup_paths.nul');
      fs.writeFileSync(listFile, chunk.join('\0') + '\0');
      git(['add', '--pathspec-from-file=' + listFile, '--pathspec-file-nul', '--']);
      fs.unlinkSync(listFile);
    }
  } catch (e) { log('❌ git add 失败：' + e.message); return false; }
  try {
    const out = git(['commit', '-m', message], {});
    log('已提交：' + (out.split('\n')[0] || message));
    return true;
  } catch (e) {
    // 「nothing to commit」不算错（并发会话抢先提了）
    log('⚠ commit 未产生（可能已被会话提交）：' + String(e.message || e).split('\n')[0]);
    return true;
  }
}

function main() {
  if (fs.existsSync(path.join(ROOT, '.git', 'index.lock'))) {
    log('3: index.lock 在（有会话/任务正在操作 git），本轮跳过');
    process.exit(3);
  }
  const repaired = guardAgentsMd();
  if (GUARD_ONLY) { log('guard-only：只跑守卫，结束'); return; }

  const rows = age.parseStatus(ROOT);
  const { codeStale, prodStale, manual } = splitStale(rows);
  // 守卫刚合回的 AGENTS.md mtime＝刚刚，判龄会漏它；但盖回发生在超龄窗口里→本轮当场提交（1113 夹具实测补上）
  if (repaired && !codeStale.includes('AGENTS.md')) codeStale.unshift('AGENTS.md');
  const today = new Date().toISOString().slice(0, 10);
  log(`盘点：脏 ${rows.length} 件；代码/规则超 ${HOURS}h＝${codeStale.length}；产物超 ${PRODUCT_HOURS}h＝${prodStale.length}；待人工（删除/改名/异常）＝${manual.length}`);
  for (const m of manual.slice(0, 20)) log('  待人工: ' + m);
  if (manual.length > 20) log('  …另有 ' + (manual.length - 20) + ' 件待人工，见 git status');

  let ok = true;
  if (codeStale.length) ok = commitPaths(codeStale, `chore(wrapup): 机器级收尾 ${today} 代码/规则 ${codeStale.length} 件（遗留超 ${HOURS}h，会话已结束）`) && ok;
  if (prodStale.length) ok = commitPaths(prodStale, `chore(wrapup): 机器级收尾 ${today} 产物/数据 ${prodStale.length} 件（遗留超 ${PRODUCT_HOURS}h）`) && ok;
  if (!codeStale.length && !prodStale.length) log('✅ 无超龄遗留，无需收尾');
  process.exit(ok ? 0 : 1);
}

main();
