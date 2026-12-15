'use strict';
// shunqi-progress.js —— 顺企当日「目标 / 已发 / 剩余」的唯一算法。
//
// 为什么单独成库（1102 I5）：这套算法原来只活在 shunqi_round_ledger.js 里（记账用），
// 而交付底账完全不知道顺企这回事——04:30 那 310 篇是当天最大的一块产出，索引里一行都没有。
// 现在底账也读同一份判据：**一份事实只允许有一处实现**，否则记账说 139/310、底账说 0/0。
//
// 判据（1112 用户定：台账记**实际发布日**）：
//   目标 = cron/example_a-shunqi-daily-target.json 的 product+news（paused:true 的账号不计）
//   已发 = progress.json 里 status=done 且 **ts 落在当天**的条数（按账号前缀分）
//   剩余 = Σ 参与账号 max(0, 目标 − 已发)
//   为什么改：顺企网后台的「今日剩余／每日上限」本来就按自然日重置，旧口径按批次号（`yy<MMDD>`）归日，
//   等于用两套日期对同一件事——1111 实测：50 条 1109 批次的稿子在 1111 发出去、ts 全是 1111，旧口径却把它们
//   记回 1109（那天的账从 221 涨到 271），而 1111 当天一分没涨。夜间班的定位是给次日备稿、稿子可以先存不发，
//   按发布日记才与平台额度、与链接汇总表的表名日期一致。
//   ⚠ 随之而来的两条性质，用数的人要知道：①**历史日会漂**——同一篇稿若被重新发布，ts 挪到新一天，
//     旧一天的数字会变小（重发不重复计数，key 唯一）；②**跨零点的轮次会被拆**——一轮 50 篇约 80 分钟，
//     23:05 起的哨位必然有一部分落在次日。这两条都比"额度对不上"轻，所以照改；`batchTotal` 保留旧口径计数供对照排障。
//   老条目没有 ts 的，回退按批次号计（免得历史账凭空缩水）。
const fs = require('fs');
const path = require('path');

function ymd(date) { return 'yy' + String(date).replace(/-/g, '').slice(2); }   // 2026-11-02 -> yy261102

// 归一日期：'2026-11-12' / '20261112' / '2026/11/12' 都收成 'YYYY-MM-DD'
function normalizeDate(date) {
  const s = String(date || '').replace(/\//g, '-');
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{8}$/.test(s)) return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8);
  return s;
}

// ts → 本地日期（服务器时区 Asia/Shanghai；顺企网额度也按这个时区重置）
function localDay(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function summarize(target, progress, date) {
  const accounts = (target && target.accounts) || {};
  const active = Object.keys(accounts).filter((a) => !(accounts[a] && accounts[a].paused));
  const paused = Object.keys(accounts).filter((a) => accounts[a] && accounts[a].paused);
  const needle = ymd(date);
  const day = normalizeDate(date);
  const byAccount = {};
  let doneOther = 0, batchTotal = 0;
  for (const k of Object.keys(progress || {})) {
    if (!k.includes('shunqi')) continue;
    const v = progress[k];
    if (!v || v.status !== 'done') continue;
    const byBatch = k.includes(needle);
    if (byBatch) batchTotal++;                        // 旧口径，只作对照，不参与 remaining
    const d = v.ts ? localDay(v.ts) : null;
    if (!(d === null ? byBatch : d === day)) continue; // 现行口径＝实际发布日；无 ts 的老条目回退按批次号
    const acc = k.split(':')[0];
    if (active.includes(acc)) byAccount[acc] = (byAccount[acc] || 0) + 1;
    else doneOther++;
  }
  let planned = 0, done = 0, remaining = 0;
  const detail = [];
  for (const a of active) {
    const t = Number(accounts[a].product || 0) + Number(accounts[a].news || 0);
    const d = byAccount[a] || 0;
    planned += t; done += d; remaining += Math.max(0, t - d);
    detail.push({ account: a, target: t, done: d, remaining: Math.max(0, t - d) });
  }
  return { accounts: active, paused, planned, done, remaining, byAccount, doneOther, detail, needle, dateDay: day, batchTotal };
}

function readJson(file) {
  try { return { data: JSON.parse(fs.readFileSync(file, 'utf8')), error: null }; }
  catch (e) { return { data: null, error: e.code === 'ENOENT' ? '不存在' : String(e.message) }; }
}

// 从工作空间读（底账与记账脚本共用；读不到就返回 error，别当成「目标 0 篇」）
function fromWorkspace(root, date) {
  const targetFile = path.join(root, 'publish-pipeline', 'cron', 'example_a-shunqi-daily-target.json');
  const progressFile = path.join(root, 'publish-pipeline', 'progress.json');
  const t = readJson(targetFile);
  if (t.error) return { error: `顺企目标表读不到（${targetFile}）：${t.error}` };
  const p = readJson(progressFile);
  if (p.error) return { error: `progress.json 读不到（${progressFile}）：${p.error}` };
  return Object.assign(summarize(t.data, p.data, date), { targetFile, progressFile });
}

module.exports = { ymd, summarize, fromWorkspace };
