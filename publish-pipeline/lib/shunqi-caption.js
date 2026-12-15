// lib/shunqi-caption.js —— 顺企网「空挂图注」的删除判据（1111 用户定：存量删图注，不补图）。
//
// 背景：示例企业A机那份适配器落后 1104 修复（a9db4dac），产品稿的正文占位符被静默删除，
// 但图注文字留了下来 ⇒ 对外页面「正文 0 图 + N 行『示意图：』」＝空挂图注。
// 1111 实测形态（后台 UEditor getContent）：图注是**独立整段**
//   <p style="margin:0 0 22px;…">示意图：信源层三项检查的字段划分（AI 生成示意图，非本项目实景）</p>
//
// 判据（三条同时成立才删一段）：
//   ① 是 <p …>…</p> 整段；② 段内**没有 <img>**；③ 段内纯文本以「示意图：」开头。
// ③ 用「开头」而不是「包含」：正文里顺带提一句「本文不附示意图：…」是合法句子，包含判据会误删整段。
//
// ⚠ 本模块只做纯文本变换，不碰网络/浏览器。调用方必须先用 lib/shunqi-public.js 判
//   「bodyImgCount===0 && captions>0」才允许删——有图的稿子图注是合法的，删了就是破坏内容。
// ⚠ residual>0 时调用方**不得保存**：说明还有删不掉的图注形态（例如嵌在 li/表格里的），
//   保存下去只会得到「改了一半」的页面，宁可留给人工。
'use strict';

const P_BLOCK = /<p\b[^>]*>[\s\S]*?<\/p\s*>/gi;
const CAPTION_HEAD = /^示意图[：:]/;

function textOf(html) {
  return String(html).replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
}

function imgCount(html) {
  return (String(html).match(/<img\b/gi) || []).length;
}

/**
 * 删掉空挂图注段。
 * @param {string} html 编辑器正文 HTML
 * @returns {{html:string, removed:string[], removedCount:number, residual:number,
 *            imgsBefore:number, imgsAfter:number, charsBefore:number, charsAfter:number,
 *            skipped:string[]}}
 *   removed  = 被删段的纯文本（逐字留证，便于改前/改后 diff）
 *   residual = 删完后仍以「示意图：」开头的段数（>0 ⇒ 调用方必须拒绝保存）
 *   skipped  = 命中「示意图：」但因含图而**保留**的段（有图稿的合法图注）
 */
function stripCaptions(html) {
  const src = String(html == null ? '' : html);
  const removed = [];
  const skipped = [];
  const out = src.replace(P_BLOCK, (block) => {
    const inner = block.replace(/^<p\b[^>]*>/i, '').replace(/<\/p\s*>$/i, '');
    const text = textOf(inner);
    if (!CAPTION_HEAD.test(text)) return block;
    if (/<img\b/i.test(inner)) { skipped.push(text); return block; }
    removed.push(text);
    return '';
  });
  let residual = 0;
  for (const m of out.match(P_BLOCK) || []) {
    const inner = m.replace(/^<p\b[^>]*>/i, '').replace(/<\/p\s*>$/i, '');
    if (CAPTION_HEAD.test(textOf(inner))) residual++;
  }
  return {
    html: out,
    removed,
    removedCount: removed.length,
    residual,
    imgsBefore: imgCount(src),
    imgsAfter: imgCount(out),
    charsBefore: textOf(src).length,
    charsAfter: textOf(out).length,
    skipped,
  };
}

/** 调用方保存前的机械门：任何一条不成立就不许保存。 */
function assertSafeToStrip(r) {
  const errs = [];
  if (!r || typeof r.html !== 'string') errs.push('结果不是对象');
  else {
    if (r.imgsAfter !== r.imgsBefore) errs.push('图数变了（' + r.imgsBefore + '→' + r.imgsAfter + '）——删图注绝不允许动图');
    if (r.residual > 0) errs.push('还剩 ' + r.residual + ' 段删不掉的图注（形态不在判据内），留人工');
    if (r.removedCount === 0) errs.push('一段都没删到——这篇不该进删除面');
    if (r.charsAfter >= r.charsBefore) errs.push('字数没减少，变换可疑');
  }
  return errs;
}

module.exports = { stripCaptions, assertSafeToStrip, textOf, imgCount, CAPTION_HEAD };