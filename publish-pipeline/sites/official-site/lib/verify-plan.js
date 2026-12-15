'use strict';
/**
 * sites/official-site/lib/verify-plan.js —— 正文回读门的两段纯逻辑
 *
 * 由来（1127）：`verify-body.js` 第一版只认「回补报告」和「手写 --ids」，
 * 而**每天的真流程里没有回补报告**——发完手头只有当天发布报告（items[].id）
 * 与断点 progress.json。判据没接进日常入口＝等于没有。这里把「组计划」抽成纯函数，
 * 顺手可测：`planForDay()` 决定哪几篇要核、缺 NewsId 的是哪几篇。
 *
 * ⚠ suffix 必须与 run-publish/state.key 一致（`<标题>:official_site`），别各写一套。
 */

const SUFFIX = ':official_site';

/** 中段取样：整篇 55%~70% 之间找一段连续 24 字（避开开头摘要与结尾套话） */
function midProbe(text) {
  const n = text.length;
  const start = Math.floor(n * 0.55);
  for (let i = start; i + 24 < n; i += 8) {
    const seg = text.slice(i, i + 24);
    if (!/[，。；：！？、（）「」""'']/.test(seg[0]) && !/[，。；：！？、（）「」""'']/.test(seg[23])) return seg;
  }
  return text.slice(start, start + 24);
}

/**
 * 按某天的批次组核验计划：标题 → NewsId。
 * 取值优先级：当天发布报告 items[].id（本轮建的/复用的）→ 断点 progress.json 的 newsId（重跑跳过的）
 * 两处都没有 ⇒ 进 missing（当天没建成稿，或报告丢了），由调用方判红。
 *
 * @param {string[]} titles      当天批次的标题（顺序即核验顺序）
 * @param {Array}    reportItems 当天 official_publish_<day>-*.json 的 items
 * @param {object}   progress    断点 progress.json 全文
 * @returns {{plan: Array<{id:string,title:string}>, missing: string[]}}
 */
function planForDay(titles, reportItems, progress) {
  const byTitle = new Map();
  for (const it of reportItems || []) {
    if (it && it.title && it.id) byTitle.set(it.title, String(it.id));
  }
  const plan = [];
  const missing = [];
  for (const t of titles || []) {
    let id = byTitle.get(t);
    if (!id) {
      const rec = progress && progress[t + SUFFIX];
      if (rec && rec.newsId) id = String(rec.newsId);
    }
    if (id) plan.push({ id, title: t });
    else missing.push(t);
  }
  return { plan, missing };
}

module.exports = { SUFFIX, midProbe, planForDay };
