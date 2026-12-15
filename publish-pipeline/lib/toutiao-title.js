'use strict';
// 头条标题查重的唯一判据实现（1020）。
// 为什么需要：头条的「与已发布内容高度相似」判定是内容级的，实测**同标题必撞**（09-18 通知、10-20 两条同题稿 06:48/06:53 双双 0 展现）；
//   而「不重复」此前只有人工要求，写稿时靠自己记。这里给出机读侧可判定的近似：
//   ① 归一化后逐字相等，或一方完整包含另一方（短标题 ≥8 字才算，避免「AI客服」这类公共词误伤）；
//   ② 归一化后的字符 bigram Dice 相似度 ≥ 阈值（默认 0.75）＝换几个字的同题稿，也要拦。
// 用 bigram 而不是编辑距离：中文没有词边界，换两个字的同题句在编辑距离上仍很近，但 bigram 能稳定落在高位；
//   同时不同主题的同领域标题（「…三条路径」vs「…四个入口」）通常 <0.5，不会大面积误伤。
// 归一化只保留汉字与字母数字：标点、空格、全角符号的差异不算不同标题（头条判重也看语义）。
const HAN_ALNUM = /[^\p{Script=Han}a-z0-9]/gu;

function normalizeTitle(s) {
  return String(s == null ? '' : s).toLowerCase().replace(HAN_ALNUM, '');
}

function bigrams(s) {
  const out = new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

// 字符 bigram Dice：2|A∩B| / (|A|+|B|)，对长度差异不敏感、对换词敏感
function diceSimilarity(a, b) {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.length < 2 || nb.length < 2) return 0;
  const A = bigrams(na);
  const B = bigrams(nb);
  let inter = 0;
  let totalA = 0;
  let totalB = 0;
  for (const v of A.values()) totalA += v;
  for (const v of B.values()) totalB += v;
  for (const [g, v] of A) if (B.has(g)) inter += Math.min(v, B.get(g));
  return (2 * inter) / (totalA + totalB);
}

function sameTitle(a, b) {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  return short.length >= 8 && long.includes(short);
}

module.exports = { normalizeTitle, diceSimilarity, sameTitle };
