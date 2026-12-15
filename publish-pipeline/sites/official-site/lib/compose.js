/**
 * sites/official-site/lib/compose.js —— 正文拼装（1127 从 publish.js 抽出，供回补工具共用）
 *
 * 抽出的原因：回补工具（backfill-content.js）要按**与首发完全一致**的规则重排正文，
 * 两处各写一份必然会漂移（配图位置差一段就是另一种排版）。这里只放纯函数，无 IO。
 */
'use strict';

/**
 * 把正文切成顶层块，**保证一字不丢**。
 *
 * 旧实现（0914–1127）是 `html.match(/<(?:h2|h3|p)…/g)` 后直接 join——只认 h2/h3/p，
 * 于是 `<ul><li>…</li></ul>` 这种列表**整段被吃掉**（1127 发现：11-26 十篇、11-25 一篇
 * 的「三条要点」在官网上全都不见了，正文看着还挺通顺，所以藏了三天没人发现）。
 *
 * 现在的做法：顺序扫描顶层块标签，块与块之间的裸文本也当一块保留；尾部落单的部分同样保留。
 * 拿不准的 html 最多是排版差一点，绝不能悄悄少一段。
 */
const BLOCK_RE = /<(h[1-6]|p|ul|ol|table|blockquote|figure|pre|dl)\b[^>]*>[\s\S]*?<\/\1>/gi;
function splitBlocks(html) {
  const src = String(html || '');
  const out = [];
  let last = 0;
  let m;
  BLOCK_RE.lastIndex = 0;
  while ((m = BLOCK_RE.exec(src))) {
    if (m.index > last) {
      const gap = src.slice(last, m.index);
      if (gap.trim()) out.push(gap);          // 块外文字：照样保留
    }
    out.push(m[0]);
    last = m.index + m[0].length;
  }
  if (last < src.length) {
    const tail = src.slice(last);
    if (tail.trim()) out.push(tail);
  }
  return out.length ? out : [src];
}

/** 把配图按约 25%/50%/75% 位置插进正文 html */
function composeBody(html, imgUrls) {
  const blocks = splitBlocks(html);
  const n = blocks.length;
  const slots = [0.25, 0.5, 0.75].map((p) => Math.max(1, Math.min(n - 1, Math.round(n * p))));
  const out = [];
  let k = 0;
  for (let i = 0; i < n; i++) {
    out.push(blocks[i]);
    while (k < slots.length && slots[k] === i + 1 && imgUrls[k]) {
      out.push('<p style="text-align:center"><img src="' + imgUrls[k] + '" style="max-width:100%" /></p>');
      k++;
    }
  }
  while (k < imgUrls.length && imgUrls[k]) {
    out.push('<p style="text-align:center"><img src="' + imgUrls[k] + '" style="max-width:100%" /></p>');
    k++;
  }
  return out.join('');
}

/** 站点图库给的是协议相对地址（//nwzimg…），正文里要补 https: */
const absoluteImg = (u) => (!u ? '' : (/^\/\//.test(u) ? 'https:' + u : u));

module.exports = { composeBody, absoluteImg, splitBlocks };
