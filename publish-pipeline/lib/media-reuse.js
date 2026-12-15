'use strict';
// media-reuse.js —— 「某媒体在本企业是否曾投过」的唯一判据实现（1211 加）。
//
// 为什么要有（1211 事故）：示例企业B #4088 换家时，执行者拿 12-01 的静态候选池快照
// （ criteria 写着「从未发布过」）当「未用过」清单，挑了区块链时报网 —— 但它 12-02、
// 12-04 已经投过两次。快照是时点数据，随投放推进必然过期，拿它判「未投过」＝不报错的失败。
// 真正的「是否投过」只能查**实际投放记录**：本地台账是全量、离线、可测的那一份。
//
// 数据源与口径：
//   · 台账 = 产物库/文档/<企业>/<YYYY-MM>/<企业>-媒体发布映射-<YYYYMMDD>.md（归档后）
//     兼容 产物库/文档/<企业>-媒体发布映射-<YYYYMMDD>.md（归档前老位置）
//   · 每行表格 = `| 第NN篇 | backendId | 标题 | 媒体名 | 单价 | 状态 | taskId | 订单ID | 链接 |`
//     ⇒ 第 4 列（索引 3）是媒体名，第 6 列（索引 6）是 taskId。
//   · **拒稿/删除不计入「投过」**：与 check_media_plan.countsAsDelivery 同口径（媒体没收到稿，
//     换家投它不算重复）。判据就地用状态列文本，不复制第二份枚举。
//
// 纯函数，无 IO 副作用（readdir/readFile 由调用方注入），可用夹具逼红，见 test_media_reuse.js。
const path = require('path');

const REJECT_WORDS = /拒稿|已拒|deleted|删除/i;

function splitRow(line) {
  if (!/^\s*\|/.test(line)) return null;
  const cells = line.split('|').map((c) => c.trim()).filter((c, i, a) => !(i === 0 && c === '') && !(i === a.length - 1 && c === ''));
  return cells.length >= 7 ? cells : null;
}

/** 从一份台账 md 文本抽出 { media: {date, title, taskId, status}[] }。 */
function parseLedgerText(text, dateFromName) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const cells = splitRow(line);
    if (!cells || !/^第\d+篇$/.test(cells[0])) continue;
    const media = (cells[3] || '').trim();
    const status = (cells[5] || '').trim();
    if (!media || REJECT_WORDS.test(status)) continue;
    out.push({ media, title: (cells[2] || '').trim(), taskId: (cells[6] || '').trim(), date: dateFromName || '', status });
  }
  return out;
}

/** 台账文件名 → 日期（YYYYMMDD → YYYY-MM-DD）；不匹配返回 ''。 */
function dateFromLedgerName(name) {
  const m = /-(\d{8})\.md$/.exec(name);
  return m ? m[1].slice(0, 4) + '-' + m[1].slice(4, 6) + '-' + m[1].slice(6, 8) : '';
}

/**
 * 汇总某企业全量台账的「媒体 → 使用记录」。
 * @param {string} enterprise 企业名（台账文件名前缀，如「示例企业B」）
 * @param {string[]} files 台账绝对路径清单（由调用方扫出，便于夹具注入）
 * @param {function(string):string} readFile 读文件函数（fs.readFileSync(path,'utf8') 的注入点）
 * @returns {{used:Object<string,Array>, files:number, rows:number}}
 */
function usedMediaFromLedgers(enterprise, files, readFile) {
  const used = Object.create(null);
  let rows = 0;
  const prefix = String(enterprise) + '-媒体发布映射-';
  for (const file of files || []) {
    const base = path.basename(file);
    if (!base.startsWith(prefix)) continue;
    const date = dateFromLedgerName(base);
    let text = '';
    try { text = readFile(file); } catch (e) { continue; } // 单份读失败跳过，不影响其余证据
    for (const rec of parseLedgerText(text, date)) {
      rows++;
      if (!used[rec.media]) used[rec.media] = [];
      used[rec.media].push(rec);
    }
  }
  for (const k of Object.keys(used)) {
    used[k].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }
  return { used, files: (files || []).filter((f) => path.basename(f).startsWith(prefix)).length, rows };
}

/** 归一化媒体名：去首尾空白、统一全半角括号，便于别名命中。 */
function normMedia(name) {
  return String(name || '').trim().replace(/[（(]/g, '(').replace(/[）)]/g, ')').replace(/\s+/g, '');
}

/**
 * 判定一批媒体是否曾投过。
 * @param {Object} used usedMediaFromLedgers().used
 * @param {string[]} names 待查媒体名（可多个）
 * @returns {{hits:Array<{name:string,count:number,first:string,last:string,taskIds:string[]}>, clean:string[]}}
 */
function reuseVerdict(used, names) {
  const hits = [], clean = [];
  for (const name of names || []) {
    const key = Object.keys(used || {}).find((k) => normMedia(k) === normMedia(name));
    const recs = key ? used[key] : null;
    if (recs && recs.length) {
      hits.push({ name, count: recs.length, first: recs[0].date, last: recs[recs.length - 1].date,
        taskIds: recs.map((r) => r.taskId).filter(Boolean) });
    } else clean.push(name);
  }
  return { hits, clean };
}

module.exports = { parseLedgerText, dateFromLedgerName, usedMediaFromLedgers, normMedia, reuseVerdict, splitRow, REJECT_WORDS };
