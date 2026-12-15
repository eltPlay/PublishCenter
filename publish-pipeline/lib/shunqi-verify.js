// lib/shunqi-verify.js —— 顺企「提交后到底是不是我这篇」的判据（1102 B1）。
//
// 事故形状（代码确证、未线上复现）：列表页按标题找人。
//   · 草稿补关键词用 `title.slice(0,12)` 找第一行 ⇒ 同前缀的旧稿会被当成刚存的草稿，
//     关键词补到旧稿上、回填旧 pro_id；
//   · 发布核验用全标题 includes ⇒ 平台把违禁词替换/截断后必然找不到，成功稿记 blocked，
//     任务书改词重投＝同一篇内容重复上线。
//
// 修法：提交前把列表里的 ID 全量快照下来，提交后**只认新增 ID**；标题匹配只作为
// 「多个新增里挑哪一个」的辅助，并支持去广告词/去标点/前缀变体。
// 本模块只做纯判定（输入＝从 DOM 抠出来的行），不碰 Playwright，便于夹具直接跑。
'use strict';

// 平台常见的「替换/删词」目标：绝对化用语与承诺类词。匹配不上时不是错，只是候选更多。
const AD_WORDS = /(最|第一|顶级|顶尖|极致|唯一|首家|独家|领先|国家级|世界级|全球领先|100%|绝对|保证|永久|免费|万能|秒杀|史无前例)/g;

/** 归一化：全半角统一、去掉空白/标点/符号、转小写。平台改写标题时通常只改词不加字。 */
function normTitle(s) {
  return String(s == null ? '' : s).normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]/gu, '')
    .toLowerCase();
}

/** 标题的「可能被平台原样保留」的几种形态（去词/去标点/前 16 字/前 12 字）。 */
function titleVariants(title) {
  const full = String(title == null ? '' : title);
  const out = [
    normTitle(full),
    normTitle(full.replace(AD_WORDS, '')),
    normTitle(full.slice(0, 16)),
    normTitle(full.slice(0, 12)),
  ];
  // 少于 6 个字的前缀区分度太低（「广东示例企业A」这种会命中半屏），只留够长的。
  return [...new Set(out.filter((v) => v.length >= 6))];
}

/** 行文本里是否还能认出这篇标题（任一未改写变体出现即认）。 */
function rowMatchesTitle(rowText, title) {
  const t = normTitle(rowText);
  if (!t) return false;
  return titleVariants(title).some((v) => t.includes(v));
}

function rowIsDraft(row) {
  return /草稿/.test(String((row && row.text) || ''));
}

/**
 * 从列表行里挑出「本次提交产生的那一行」。
 *
 * @param {object} p
 * @param {Array<{text:string,id:string,ext?:string}>} p.rows  列表页抠出来的行
 * @param {Set<string>|string[]|null} p.beforeIds  提交前的 ID 快照；null＝快照失败
 * @param {string} p.title
 * @param {boolean} [p.requirePublished]  true＝只认非草稿行（正式发布核验）
 * @returns {{row:object|null, reason:string}}
 *   reason: new-id+title | new-id-only | new-id-ambiguous | title-only(无快照降级) | none | draft-only
 */
function pickRow({ rows, beforeIds, title, requirePublished }) {
  // 列表页 tr 里常嵌 li，同一行可能被抓到两次；按 ID 去重，别让「新增只有一个」变成两个。
  const seen = new Set();
  const list = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.id)
    .filter((r) => { const id = String(r.id); if (seen.has(id)) return false; seen.add(id); return true; });
  const hasSnapshot = beforeIds !== null && beforeIds !== undefined;
  const before = beforeIds instanceof Set ? beforeIds : new Set(Array.isArray(beforeIds) ? beforeIds.map(String) : []);
  const pool = hasSnapshot ? list.filter((r) => !before.has(String(r.id))) : list;
  const usable = requirePublished ? pool.filter((r) => !rowIsDraft(r)) : pool;

  if (usable.length) {
    const byTitle = usable.filter((r) => rowMatchesTitle(r.text, title));
    if (byTitle.length) return { row: byTitle[0], reason: hasSnapshot ? 'new-id+title' : 'title-only' };
    // 标题被平台改写时仍要认账——但只在「新增的只有一个」时才敢认，多个新增无法区分。
    if (hasSnapshot && usable.length === 1) return { row: usable[0], reason: 'new-id-only' };
    if (!hasSnapshot && usable.length === 1) return { row: usable[0], reason: 'title-only' };
    return { row: null, reason: 'new-id-ambiguous' };
  }
  // 新增行全被「正式发布」筛掉了：刚提交的这篇只落了草稿，不算发布。
  if (pool.length) {
    if (requirePublished && pool.every(rowIsDraft)) return { row: null, reason: 'draft-only' };
    return { row: null, reason: 'new-id-ambiguous' };
  }
  // 有快照却零新增，却有一模一样的标题：那是旧稿，绝不能认（正是这条洞会改掉旧稿）。
  if (hasSnapshot && list.some((r) => rowMatchesTitle(r.text, title))) return { row: null, reason: 'old-row-only' };
  return { row: null, reason: 'none' };
}

module.exports = { AD_WORDS, normTitle, titleVariants, rowMatchesTitle, rowIsDraft, pickRow };
