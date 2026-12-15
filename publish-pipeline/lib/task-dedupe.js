// task-dedupe.js —— GEO 媒体订单行的「按任务身份去重」唯一实现（1019 立）。
//
// 为什么要有这一份：`media_publish.js ledger` 拉订单列表时按 page=1..6、pageSize=50 翻页，
//   翻到「不足一页」才停。但**小租户（订单总数 < 一页）后台会忽略 page 参数、每页返回同一批**
//   ——1019 实测：示例企业D当天 5 单被拉成 6 页 × 5 单，台账写出 30 行，「合计」与终态核对一起被灌水，
//   而且全程不报错（重复行看起来完全正常）。台账是交付物，行数错＝交付错。
//
// 判据取向：**宁可留重复行，也不静默丢单**。认不出身份的行原样保留（返回 null 键），
//   因为「少一行真单」比「多一行假单」严重得多——少一行会让次日误判成「这篇没发过」而重发花钱。
//
// 回退键里带上 createdAt 是刻意的：同篇同媒体可能真的存在两张单（0921 事故＝人工单与脚本单
//   同篇同媒体双双发布），只按 articleId+mediaName 合并会把两张真单并成一张、把事故藏起来。
//
// 自测：runtime\node\node.exe publish-pipeline\scripts\test-task-dedupe.js（已挂 selfcheck「1r」）

'use strict';

function taskKey(t) {
  if (!t || typeof t !== 'object') return null;
  // 1113 修：后台对「已拒稿」等未映射行把 id 填 0（真实号在 taskId），而 0 不是 undefined/null/''，
  //   旧判据照收 ⇒ 全租户所有 id=0 行塌成同一身份，12 张拒稿单台账只登 1 行（11-13 实测：示例企业B 12 单登 1、
  //   示例企业A 5 单登 1，全程不报错）。0 视同缺号，改走 taskId；两处都认不出才退回 alt/无键保留。
  const nz = (v) => (v === undefined || v === null || v === '' || Number(v) === 0) ? null : String(v);
  const id = nz(t.id) || nz(t.taskId);
  if (id !== null) return 'id:' + id;
  const { articleId, mediaName, createdAt } = t;
  if (articleId !== undefined && articleId !== null && mediaName) {
    return 'alt:' + articleId + '|' + mediaName + '|' + (createdAt === undefined ? '' : createdAt);
  }
  return null;
}

function dedupeTasks(items) {
  const seen = new Set();
  const out = [];
  const stats = { in: (items || []).length, dropped: 0, noKey: 0 };
  for (const t of items || []) {
    const k = taskKey(t);
    if (k === null) { stats.noKey++; out.push(t); continue; }
    if (seen.has(k)) { stats.dropped++; continue; }
    seen.add(k);
    out.push(t);
  }
  stats.out = out.length;
  return { rows: out, stats };
}

module.exports = { dedupeTasks, taskKey };
