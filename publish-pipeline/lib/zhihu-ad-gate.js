'use strict';
// zhihu-ad-gate.js —— 知乎族媒体「内容广告太硬」拒稿的建单前判据（1211 立，唯一实现）。
//
// 为什么要有：知乎族（family=知乎 / noContact）先后三次以「内容广告太硬」「内容广告太硬了发不了」
//   拒稿（12-10 妆造网删稿、12-11 妆品网 taskId3590 + 云随吾心动 taskId3591）。根因＝硬广尺度判据
//   只在写稿前的 Python 早停门 check_example_f_topics.py --level L0（靠人传参），日常 batch/pub 建单入口
//   只判极限词/裸链/相对链，于是带卖点段、售后承诺、联系方式的 L2 稿照直投到知乎族。
//
// 判据边界（实证 12-10 L0 成功稿 vs 12-11 被拒稿全文对比）：
//   ✅ 成功 L0 稿**保留**一句固定尾段「关于示例企业F：…亲肤硅胶…12 个月质保」⇒ 尾段里的质保/品牌定位不算硬广。
//   ❌ 被拒稿的硬广在**正文段落**里：产品推销句（多款电动器具支持 APP 与小程序联动、产品页会写明…）、
//      售后承诺铺陈（整机享 12 个月质保、非人为故障只换不修、未拆封 7 日无理由退货）、
//      联系方式（官网域名/公众号/二维码/微信号）。
//   ⇒ 做法：先从 html 剥掉「关于示例企业F」固定尾段，再在剩余正文里扫这些元件，命中即判红。
//
// 判据词表正本＝publish-pipeline/config/zhihu-ad-patterns.json（1211 创作模式硬化：JS/Python 同读一份）。
// 判定逻辑在本文件（纯函数、无网络 IO），夹具＝test_zhihu_ad_gate.js（含变异证明能红）。
// 只对企业 media-plan 里 family=知乎 或 noContact=true 的媒体生效；其他企业/媒体不受影响。
const fs = require('fs');
const path = require('path');
const PATTERNS = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', 'config', 'zhihu-ad-patterns.json'), 'utf8'));

// 售段起点标记：从第一个标记段落起（含）到结尾视为固定落款，不参与硬广扫描。
const TAIL_MARK = new RegExp(PATTERNS.tailMark, 'i');
const TAIL_BACKTRACK = PATTERNS.tailBacktrack;
const TAIL_BACKTRACK_MAX = PATTERNS.tailBacktrackMax;

// 联系方式类 + 正文产品推销／售后承诺铺陈——「内容广告太硬」的直接特征。
// ⚠ 只在剥掉固定尾段后判，故尾段那句「12 个月质保」不误伤；正文里再讲一遍才算硬广。
const mkPatterns = (rows) => rows.map(([re, what]) => [new RegExp(re, 'i'), what]);
const CONTACT_PATTERNS = mkPatterns(PATTERNS.contact);
const PROMO_PATTERNS = mkPatterns(PATTERNS.promo);

function stripTail(html) {
  const s = String(html || '');
  const at = s.search(TAIL_MARK);
  if (at < 0) return s;
  // 尾段起点可能在 <p> 内，往前退到最近的段落起点；退不到就整体从标记处截。
  const p = s.lastIndexOf(TAIL_BACKTRACK, at);
  return s.slice(0, p >= 0 && at - p < TAIL_BACKTRACK_MAX ? p : at);
}

function scanPatternList(text, list) {
  const out = [];
  for (const [re, what] of list) {
    const m = re.exec(text);
    if (m) out.push({ what, hit: m[0].slice(0, 30) });
  }
  return out;
}

/** 一部稿子对知乎族的广告痕迹体检。返回 { contact:[], promo:[], findings:[] }。 */
function zhihuAdFindings(title, html) {
  const body = stripTail(html);
  const contact = scanPatternList(body, CONTACT_PATTERNS);
  const promo = scanPatternList(body, PROMO_PATTERNS);
  const findings = contact.map((x) => '知乎族不得带' + x.what + '「' + x.hit + '」')
    .concat(promo.map((x) => '知乎族正文不得堆' + x.what + '「' + x.hit + '」'));
  return { contact, promo, findings };
}

/** 该媒体是否知乎族（media-plan 条目的 family=知乎 或 noContact=true）。ent/name 由调用方现读传入。 */
function isZhihuFamily(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return String(entry.family || '').trim() === '知乎' || entry.noContact === true;
}

module.exports = { zhihuAdFindings, stripTail, isZhihuFamily, CONTACT_PATTERNS, PROMO_PATTERNS, TAIL_MARK };
