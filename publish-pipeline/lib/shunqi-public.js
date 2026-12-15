// lib/shunqi-public.js —— 顺企网**对外公开页**的正文/相册配图判据（1111）。
//
// 为什么要有这一份：1111 第一版探针数 `img[src*="img.11467.com"]` 与注入签名
// `style="max-width:100%"`，28 页全报 0，据此写下「平台剥正文图」的定论——**是假阴性**。
// 平台保存后会把正文内嵌图改写成懒加载：
//   <p style="text-align:center;margin:14px 0">
//     <img src="//static.11467.com/img/lazy.gif" data-src="//img26.11467.com/…webp" class="lazy">
//   </p>
// 真图 URL 搬进 data-src、inline style 被剥掉 ⇒ 旧判据两个特征同时消失。
// 所以判据只认「正文容器里的 <img>」，src 与 data-src 都算，不认任何注入签名。
//
// 公开页有**三套模板**（都要认，漏一套＝把那一套全判成「没图」或「读不出」）：
//   · 商铺子域 <shop>.11467.com/product/<id>.asp → div.boxcontent.text_content.info_content
//   · 商铺子域 <shop>.11467.com/news/<id>.asp    → div.content.newscontent
//   · 新版商铺产品页（示例企业A/示例企业A2）          → div.boxcontent.info_content（少 text_content 一词）
//   · 城市频道 dongguan.11467.com/info/<id>.htm  → div.text.content_style（progress 里产品落的就是这条）
//
// 本模块只做纯解析（输入＝公开页 HTML 字符串），不碰 Playwright/网络，便于夹具直接跑。
'use strict';

const BODY_MARKS = [
  { kind: 'product', tpl: 'shop', re: /<div\s+class="boxcontent text_content info_content"\s*>/i },
  { kind: 'news', tpl: 'shop', re: /<div\s+class="content newscontent"\s*>/i },
  // 第三套：新版商铺产品页（示例企业A/示例企业A2 实测）少了 text_content 这个词。
  // 漏认它＝整批报 no-body-container，1111 采样时当场撞到（这也是判据必须报「读不出」而不是静默判 0 的理由）。
  { kind: 'product', tpl: 'shop2', re: /<div\s+class="boxcontent info_content"\s*>/i },
  { kind: 'product', tpl: 'city', re: /<div\s+class="text content_style"\s*>/i },
];

/** 从 startIdx 处的 <div …> 起按 div 深度取到配对闭合，返回内部 HTML（取不到配对返回 null）。 */
function innerDiv(html, startIdx) {
  const open = html.indexOf('>', startIdx);
  if (open < 0) return null;
  let depth = 1;
  const re = /<div\b|<\/div\s*>/gi;
  re.lastIndex = open + 1;
  let m;
  while ((m = re.exec(html))) {
    depth += m[0][1] === '/' ? -1 : 1;
    if (depth === 0) return html.slice(open + 1, m.index);
  }
  return null;
}

function imgTags(html) {
  return [...String(html).matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
}

function attr(tag, name) {
  const m = tag.match(new RegExp('\\b' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i'));
  if (!m) return '';
  return (m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] || '').trim();
}

/** 正文里的图：真 URL 优先取 data-src（懒加载），否则取 src；lazy.gif 占位不算真图。 */
function bodyImages(bodyHtml) {
  return imgTags(bodyHtml).map((tag) => {
    const src = attr(tag, 'src');
    const dataSrc = attr(tag, 'data-src');
    const real = dataSrc || src;
    return { src, dataSrc, real, lazy: /lazy\.gif/i.test(src) || /\blazy\b/i.test(attr(tag, 'class')) };
  }).filter((x) => x.real && !/lazy\.gif/i.test(x.real));
}

/**
 * 解析顺企网对外公开页。
 * @param {string} html 原始 HTML（桌面版，两套模板见文件头）
 * @returns {{ok:boolean, kind:string, tpl:string, reason:string, title:string,
 *            bodyImgs:Array, bodyImgCount:number, lazyCount:number,
 *            captions:number, placeholders:number, albumCount:number, coverSrc:string,
 *            publishedAt:string, updatedAt:string, bodyChars:number}}
 *   ok=false 的三种情形：空响应、找不到正文容器（改版/拦截页）、正文容器未闭合。
 */
function parsePublicPage(html) {
  const h = String(html == null ? '' : html);
  const out = {
    ok: false, kind: 'unknown', tpl: '', reason: '', title: '',
    bodyImgs: [], bodyImgCount: 0, lazyCount: 0,
    captions: 0, placeholders: 0, albumCount: 0, coverSrc: '',
    publishedAt: '', updatedAt: '', bodyChars: 0,
  };
  if (!h.trim()) { out.reason = 'empty-html'; return out; }

  const tm = h.match(/<title>([\s\S]*?)<\/title>/i);
  out.title = tm ? tm[1].replace(/\s+/g, ' ').trim() : '';

  let mark = null;
  let start = -1;
  for (const b of BODY_MARKS) {
    const m = b.re.exec(h);
    if (m) { mark = b; start = m.index; break; }
  }
  if (!mark) {
    // 拦截判据只看 <title>：正文/页脚里出现「403」多半是备案号（粤公网安备 44030702000007号），
    // 全文扫关键字会把正常页判成拦截页——1111 第一版就这么把 43 页城市频道页全判废了。
    out.reason = /验证|访问频繁|拒绝访问|Forbidden/i.test(out.title) ? 'blocked-page' : 'no-body-container';
    return out;
  }
  const body = innerDiv(h, start);
  if (body === null) { out.reason = 'unclosed-body-container'; return out; }

  out.kind = mark.kind;
  out.tpl = mark.tpl;
  out.ok = true;
  out.bodyImgs = bodyImages(body);
  out.bodyImgCount = out.bodyImgs.length;
  out.lazyCount = out.bodyImgs.filter((x) => x.lazy).length;
  out.captions = (body.match(/示意图[：:]/g) || []).length;
  out.placeholders = (body.match(/<!--\s*IMG\d*\s*-->/gi) || []).length;
  out.bodyChars = body.replace(/<[^>]+>/g, '').replace(/\s+/g, '').length;

  if (mark.kind === 'product') {
    out.albumCount = imgTags(h).filter((t) => /\bab_im\b/i.test(attr(t, 'class'))).length;
    const mid = imgTags(h).find((t) => /id\s*=\s*["']?mid_pic/i.test(t));
    out.coverSrc = mid ? attr(mid, 'src') : '';
  } else {
    const cm = h.match(/<div\s+class="news_img"\s*>([\s\S]*?)<\/div>/i);
    const ci = cm ? imgTags(cm[1])[0] : null;
    out.coverSrc = ci ? attr(ci, 'src') : '';
    out.albumCount = out.coverSrc ? 1 : 0;
  }
  const pm = h.match(/发布时间[：:]\s*([0-9]{4}-[0-9]{2}-[0-9]{2}(?:\s+[0-9:]+)?)/);
  const um = h.match(/更新时间[：:]\s*([0-9]{4}-[0-9]{2}-[0-9]{2}(?:\s+[0-9:]+)?)/);
  out.publishedAt = pm ? pm[1].trim() : '';
  out.updatedAt = um ? um[1].trim() : '';
  return out;
}

/**
 * 发后回读判定：本次注入的正文图，在对外页面上活下来了几张。
 * @param {object} parsed parsePublicPage 的结果
 * @param {number} expect 适配器本次注入的正文图张数（占位符替换成功数）
 * @returns {{verdict:string, reason:string}}
 *   verdict: ok | partial | missing | orphan-captions | unreadable
 *   ⚠ missing/orphan-captions 只判「这一篇的图没落地」，**不推翻已发布事实**——
 *     调用方不得据此 throw（throw 会被记 blocked → 改词重投 → 同一篇重复上线，1102 B1 的坑）。
 */
function judgeReadback(parsed, expect) {
  const exp = Number(expect) || 0;
  if (!parsed || !parsed.ok) {
    return { verdict: 'unreadable', reason: '公开页读不出正文容器(' + ((parsed && parsed.reason) || 'no-html') + ')' };
  }
  const n = parsed.bodyImgCount;
  if (n === 0 && parsed.captions > 0) {
    return { verdict: 'orphan-captions', reason: '正文 0 图却留着 ' + parsed.captions + ' 行「示意图：」图注＝空挂图注' };
  }
  if (exp > 0 && n === 0) return { verdict: 'missing', reason: '本次注入 ' + exp + ' 张，公开页正文 0 张' };
  if (exp > 0 && n < exp) return { verdict: 'partial', reason: '本次注入 ' + exp + ' 张，公开页正文只有 ' + n + ' 张' };
  return { verdict: 'ok', reason: '正文图 ' + n + '/' + exp + (parsed.captions ? '，图注 ' + parsed.captions + ' 行' : '') };
}

module.exports = { parsePublicPage, judgeReadback, innerDiv, bodyImages, attr, imgTags, BODY_MARKS };