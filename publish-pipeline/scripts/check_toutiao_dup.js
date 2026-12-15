#!/usr/bin/env node
// check_toutiao_dup.js —— 今日头条「近 30 天不重复」机器门（1020 立）。
//
// 为什么需要：头条的「与已发布内容高度相似」判定是内容级的，同题稿会被限成「仅推荐给粉丝」；
//   09-18 与 10-20 两次实测都撞在这上面，而此前「每日 2 篇头条不与近期重复」只有人工要求。
//   1020 用户定：**近 3 天扩到近 30 天**，并做成机器门（写稿后、转批次前必须过）。
//
// 判据（与 lib/toutiao-title.js 同源，别另写一套）：
//   ① 归一化后逐字相等，或一方完整包含另一方（短标题 ≥8 字）→ error（同题）
//   ② 归一化后的字符 bigram Dice ≥ --threshold（默认 0.75）→ error（换几个字的同题稿）
//   ③ 0.6 ≤ Dice < 阈值 → warn（提示人工看一眼，不判负）
//
// 对照池：`产物库/文档/` 下同企业、platform 以「今日头条」开头的成稿 md（按 frontmatter date 或文件名尾 -YYYYMMDD 判定日期）；
//   扫描面走 lib/docscan.js（第一层 + 企业/月份 + 批次层），1101 分层后不再只看第一层。
//   注意：文件被瘦身清理掉会缩短对照池，所以本门只是「成稿侧」的机器兜底，不替代写稿前读发布史。
//   今天当天的篇目之间也互查（本批 2 篇不得同题）。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\check_toutiao_dup.js [YYYYMMDD] [--enterprise 示例企业A]
//       [--days 30] [--threshold 0.75] [--dir 产物库\文档]
// 退出码：0 = 无重复；1 = 有重复/高相似（改标题重跑）；2 = 输入目录不可读/参数非法。
'use strict';
const fs = require('fs');
const path = require('path');
const { sameTitle, diceSimilarity } = require('../lib/toutiao-title');
const { iterDocMd } = require('../lib/docscan');

const ROOT = path.resolve(__dirname, '..', '..');
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const dateArg = argv.find((a) => /^\d{8}$/.test(a)) || null;
const enterprise = argOf('--enterprise', '示例企业A');
const days = parseInt(argOf('--days', '30'), 10);
const threshold = parseFloat(argOf('--threshold', '0.75'));
const dirArg = argOf('--dir', '产物库/文档');

function dayNumber(yyyymmdd) {
  return Math.floor(Date.UTC(+yyyymmdd.slice(0, 4), +yyyymmdd.slice(4, 6) - 1, +yyyymmdd.slice(6, 8)) / 86400000);
}
function todayLocal() {
  const d = new Date();
  return '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function scanArticles(dir) {
  const out = [];
  // 1101 起稿件在 `企业/YYYY-MM/` 下；直接 readdirSync 只看到第一层，
  // 2026-12-02 示例企业A 17 篇里头条 2 篇就是这么漏掉的。统一走 docscan。
  for (const abs of iterDocMd('*.md', dir)) {
    const f = path.basename(abs);
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch (e) { continue; }
    const fm = parseFrontmatter(text);
    if (!/^今日头条/.test(fm.platform || '')) continue;
    const fmDate = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(fm.date || '');
    const nameDate = /-(\d{8})\.md$/.exec(f);
    const date = fmDate ? fmDate[1] + fmDate[2] + fmDate[3] : (nameDate ? nameDate[1] : null);
    if (!date) continue;
    const ent = fm.enterprise || f.split('-')[0];
    const title = fm.title || '';
    if (!title) continue;
    out.push({ file: path.relative(dir, abs).replace(/\\/g, '/'), title, date, enterprise: ent });
  }
  return out;
}

// 纯函数：给定文章列表与目标日，产出判定结果（测试直接调它，不碰进程退出）
function judge(articles, { date, enterprise: ent, days: winDays, threshold: thr }) {
  const target = /^\d{8}$/.test(date) ? date : todayLocal();
  const tNum = dayNumber(target);
  const all = articles.filter((a) => a.enterprise === ent);
  const today = all.filter((a) => a.date === target);
  const past = all.filter((a) => a.date < target && tNum - dayNumber(a.date) <= winDays);
  const rows = [];
  const errors = [];
  const warnings = [];

  const checkPair = (a, b, kind) => {
    const sim = diceSimilarity(a.title, b.title);
    const same = sameTitle(a.title, b.title);
    const hit = same || sim >= thr;
    const row = { title: a.title, other: b.title, file: a.file, otherFile: b.file, otherDate: b.date, sim, same, kind, hit };
    if (hit) {
      errors.push(row);
      row.reason = same ? '同题（归一化后相等或完整包含）' : ('高度相似（Dice ' + sim.toFixed(3) + ' ≥ ' + thr + '）');
    } else if (sim >= 0.6) {
      warnings.push(row);
    }
    return row;
  };

  for (const a of today) {
    let best = null;
    for (const b of past) {
      const row = checkPair(a, b, 'past');
      if (!best || row.sim > best.sim) best = row;
    }
    rows.push({ title: a.title, file: a.file, best, hits: errors.filter((e) => e.title === a.title && e.kind === 'past') });
  }
  for (let i = 0; i < today.length; i++) {
    for (let j = i + 1; j < today.length; j++) {
      const row = checkPair(today[i], today[j], 'same-day');
      if (row.hit) rows.push({ title: today[i].title, file: today[i].file, best: row, hits: [row] });
    }
  }
  return { date: target, enterprise: ent, days: winDays, threshold: thr, todayCount: today.length, pastCount: past.length, rows, errors, warnings };
}

function main() {
  const dir = path.isAbsolute(dirArg) ? dirArg : path.join(ROOT, dirArg);
  if (!fs.existsSync(dir)) { console.error('[头条查重] 目录不存在：' + dir); process.exit(2); }
  const date = dateArg || todayLocal();
  if (!/^\d{8}$/.test(date)) { console.error('[头条查重] 日期非法：' + date); process.exit(2); }
  if (!(days > 0) || !(threshold > 0 && threshold <= 1)) { console.error('[头条查重] --days/--threshold 非法'); process.exit(2); }

  const res = judge(scanArticles(dir), { date, enterprise, days, threshold });
  console.log('[头条查重] ' + res.date + ' ' + res.enterprise + '：今日 ' + res.todayCount + ' 篇，对照近 ' + res.days + ' 天 ' + res.pastCount + ' 篇（阈值 Dice ≥ ' + res.threshold + '）');
  if (!res.todayCount) {
    console.log('[头条查重] 本日没有今日头条成稿，跳过（若按计划应有 2 篇，先确认是不是漏写）');
    return 0;
  }
  for (const r of res.rows) {
    if (!r.best) { console.log('  ⚪ 《' + r.title + '》 近 ' + res.days + ' 天无同平台成稿可比'); continue; }
    const hit = r.hits.length > 0;
    const b = r.hits[0] || r.best;
    const rel = b.kind === 'same-day' ? '今日另一篇' : (b.otherDate.slice(0, 4) + '-' + b.otherDate.slice(4, 6) + '-' + b.otherDate.slice(6, 8));
    console.log('  ' + (hit ? '❌ ' : '✅ ') + '《' + r.title + '》 最相近 ' + rel + '《' + b.other + '》 Dice=' + b.sim.toFixed(3)
      + (hit ? ' ← ' + b.reason : ''));
  }
  for (const w of res.warnings) {
    console.log('  🟡 待复核：《' + w.title + '》 vs ' + w.otherDate + '《' + w.other + '》 Dice=' + w.sim.toFixed(3) + '（≥0.6，人工看一眼是否同题）');
  }
  if (res.errors.length) {
    console.log('[头条查重] ' + res.errors.length + ' 处判负 —— 改标题（换切口/换问法，别只换几个字）后重跑；同题稿会被头条限成「仅推荐给粉丝」');
    return 1;
  }
  console.log('[头条查重] 通过：近 ' + res.days + ' 天无同题/高相似标题' + (res.warnings.length ? '（' + res.warnings.length + ' 条待复核见上）' : ''));
  return 0;
}

if (require.main === module) process.exit(main());
module.exports = { judge, scanArticles, parseFrontmatter, todayLocal };
