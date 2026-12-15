#!/usr/bin/env node
// gen_image_labels.js —— 从「企业配图/<企业>/」的**目录名与文件名**派生 `配图标签.json` 初稿。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\gen_image_labels.js <企业>
//   ... <企业> --write            # 写盘（目标已存在时拒绝）
//   ... <企业> --write --force    # 覆盖已有表（先自动留底）
//   ... <企业> --json             # 只输出表 JSON（便于 diff）
//   runtime\node\node.exe publish-pipeline\scripts\gen_image_labels.js --selftest
//
// 为什么要有它：标签表是图题相关性校验的唯一数据源（`lib/image-match.js`），手工给几百张图打标
// 不现实；而按品类/场景建目录的企业（东莞示例企业E `产品图/A-音视频工程数据线`、`厂区实景/01-江西基地-办公楼`）
// 目录名本身就带语义，可机械派生。示例企业A那张表也是「由文件名描述派生」的同一做法。
//
// 两条判据：
//   ①**派生不出的不猜**。`示例企业B配图37.jpg` 这种纯序号名没有任何主题信息，硬塞 tags 会误拦
//     （`image-match` 的 `NO_TOPIC_MATCH` 是 error 而不是 warn），所以留空并在摘要里点名，
//     让业务只处理「派生不出」的那部分，而不是从零写几百条。
//   ②**长复合词要补上位品类**。标题里通常只写「数据线」「音响线」，不会写全称
//     「音视频工程数据线」，所以除全称外再补一个品类后缀 tag（`音视频工程数据线` → `数据线`）。
const path = require('path');
const fs = require('fs');
const store = require('../auth-manager/store');

const LABEL_FILE = '配图标签.json';
const IMAGE_RE = /\.(png|jpe?g|webp)$/i;
// 序号前缀：`A-` / `A01-` / `01-` / `3_`（**不吞 `3.5` 这种规格数字**——分隔符只认 - 和 _）
const SEQ_PREFIX = /^(?:[A-Za-z]{1,3}\d{0,3}[-_]|\d{1,3}[-_])/;
const SPLIT = /[-_与、，,\s]+/;
const MAX_TAGS = 6;
// 目录级「组织方式」词：语义是这组图怎么归类，不是主题；自身不进 tags，只映射上位场景词。
// （东莞示例企业E的 `厂区实拍/1.jpg` 文件名没有信息，全靠这里给出「厂区」。）
const GENERIC_DIRS = {
  产品图: [],
  厂区实景: ['厂区'],
  厂区实拍: ['厂区'],
  实景: ['厂区'],
  实拍: ['厂区'],
  场景: [],
  素材: [],
  其他: [],
};
// 上位品类词（源自本企业知识库 `04-产品矩阵全表` 的 A–F 系列品类名）。
// 标题里通常只写品类，不会写全称，所以全称之外再补这些词；纯正则切中文会切错字位。
const CATEGORY_WORDS = [
  '音视频', '数据线', '音频线', '视频线', '音响线', '舞台音响', '打印线', '电源线', '延长线',
  '分屏器', '转换器', '分线器', '网线钳', '水晶头', '综合布线', '网卡', 'HDMI', 'VGA', 'DVI', 'USB',
];
function extraTags(w) {
  const out = [];
  for (const c of CATEGORY_WORDS) {
    if (c !== w && w.includes(c) && !out.includes(c)) out.push(c);
  }
  return out;
}

const isNoise = (w, shortName) => /^\d+$/.test(w)
  || w.length < 2
  || (shortName && w === shortName)          // 「示例企业B配图1」里的企业名不构成主题
  || /配图\d*$/.test(w)
  || /^(?:img|dsc|dscn|微信图片|屏幕截图|screenshot)$/i.test(w);

// 一段目录名/文件名 → 可当 tag 的词。composite=false 时不再递归取后缀（避免后缀的后缀）。
function words(seg, shortName, composite) {
  const out = [];
  const push = (w) => { if (w && !out.includes(w) && !isNoise(w, shortName)) out.push(w); };
  const raw0 = String(seg || '').replace(IMAGE_RE, '').replace(SEQ_PREFIX, '');
  const generic = Object.prototype.hasOwnProperty.call(GENERIC_DIRS, raw0.trim());
  if (generic) {
    for (const w of GENERIC_DIRS[raw0.trim()]) push(w);
    return out;
  }
  for (const raw of raw0.split(SPLIT)) {
    const w = raw.trim().replace(SEQ_PREFIX, '');
    push(w);
    if (composite !== false) for (const c of extraTags(w)) push(c);
  }
  return out;
}

function deriveTable(ent, files, dir, today) {
  const shortName = (() => { try { return store.shortNameOf(ent); } catch (_) { return ''; } })();
  const images = {};
  const dup = [];
  const untagged = [];
  for (const f of files) {
    const base = path.basename(f);
    if (images[base]) { dup.push(base); continue; }          // 库内 basename 必须唯一，否则两条互相覆盖
    const rel = path.relative(dir, f).split(path.sep);
    rel.pop();
    const tags = [];
    for (const seg of rel) {
      for (const w of words(seg, '', false)) if (!tags.includes(w)) tags.push(w);
    }
    for (const w of words(base, shortName, true)) if (!tags.includes(w)) tags.push(w);
    const picked = tags.slice(0, MAX_TAGS);
    if (!picked.length) untagged.push(base);
    images[base] = {
      tags: picked,
      brand_visible: false,
      banned: false,
      note: picked.length ? '由目录/文件名派生（' + today + '）' : '无主题词可派生，待人工补 tags 或标 banned',
    };
  }
  const table = {
    _说明: '由 gen_image_labels.js 从目录名/文件名机械派生（' + today + '）。tags 给机器读：'
      + 'image-match.js 用它与标题/关键词/小标题求交集，交集为 0 且库内有更高分图时判 error。'
      + '派生不出的图 tags 为空（该图只报 NO_TAGS warn，不拦），请人工补或标 banned。'
      + '键＝基名，库内（含子目录）必须唯一。未登记的图＝放行不判负。',
    _synonyms: {},
    images,
  };
  return { table, dup, untagged };
}

// --force 的合并覆写（1105 立）：派生只产 _说明/_synonyms/images 三块，而 1029 之后各家
// 手加了 `图文一致`（图文一致门的词表正本）与 `自动选图` —— 整份覆盖会让那些门静默失效。
// 规则：未知顶层键一律保留；_synonyms 保留旧值（派生恒为 {}）；images 以本次派生为准，
// 但**旧条目里不在本次候选面的保留**（`_PPT素材` 这类 _ 目录不进挑图池，示例企业A 94 张 deck 页
// 全在表里——覆盖掉就再也挑不到，且没人会去 .bak 里捞）。
function mergeTable(existing, derived) {
  if (!existing || typeof existing !== 'object') return { table: derived, keptKeys: [], keptImages: [] };
  const out = Object.assign({}, derived);
  const keptKeys = [];
  for (const [k, v] of Object.entries(existing)) {
    if (k in derived) continue;
    out[k] = v; keptKeys.push(k);
  }
  const syn = existing._synonyms;
  if (syn && typeof syn === 'object' && Object.keys(syn).length) out._synonyms = syn;
  const oldImgs = (existing.images && typeof existing.images === 'object') ? existing.images : {};
  const keptImages = Object.keys(oldImgs).filter((k) => !(k in derived.images));
  for (const k of keptImages) out.images[k] = oldImgs[k];
  return { table: out, keptKeys, keptImages };
}

function main() {
  const argv = process.argv.slice(2);
  const ent = argv.filter((a) => !a.startsWith('--'))[0];
  const WRITE = argv.includes('--write');
  const FORCE = argv.includes('--force');
  const JSON_ONLY = argv.includes('--json');
  const today = new Date().toISOString().slice(0, 10);

  if (!ent) { console.error('用法：gen_image_labels.js <企业> [--write] [--force] [--json]'); process.exit(2); }
  const dir = store.imageLibraryDir(ent);
  if (!dir) { console.error('企业名不合法，无法定位配图库：' + ent); process.exit(2); }
  if (!fs.existsSync(dir)) { console.error('配图目录不存在：' + dir); process.exit(2); }
  // 复用挑图池的候选面（已排除 _ 目录、总裁班实操班、营业执照）——表与池必须同一口径，
  // 否则会给永远挑不到的图打标，或漏标能挑到的图。
  const files = store.listImages(dir);
  if (!files.length) { console.error('候选面 0 张图（' + dir + '）——先放图再建表'); process.exit(2); }

  const { table: derivedTable, dup, untagged } = deriveTable(ent, files, dir, today);
  let table = derivedTable;
  if (dup.length) {
    console.error('REFUSED: 库内基名重复 ' + dup.length + ' 处，标签表会互相覆盖：');
    for (const d of dup.slice(0, 10)) console.error('  ' + d);
    process.exit(3);
  }

  const target = path.join(dir, LABEL_FILE);
  const tagged = Object.keys(table.images).length - untagged.length;
  if (JSON_ONLY) { process.stdout.write(JSON.stringify(table, null, 1) + '\n'); return; }

  console.log('企业        : ' + ent);
  console.log('候选图      : ' + files.length + ' 张');
  console.log('可派生 tags : ' + tagged + ' 张');
  console.log('派生不出    : ' + untagged.length + ' 张' + (untagged.length ? '（' + untagged.slice(0, 5).join('、') + (untagged.length > 5 ? ' …' : '') + '）' : ''));
  const sample = Object.entries(table.images).filter(([, v]) => v.tags.length).slice(0, 3);
  for (const [k, v] of sample) console.log('  例: ' + k + ' → ' + v.tags.join(' / '));

  if (!WRITE) {
    console.log('\n（未写盘；确认无误后加 --write）');
    return;
  }
  if (fs.existsSync(target) && !FORCE) {
    console.error('\nREFUSED: ' + target + ' 已存在（手工表可能比派生更准）。确实要覆盖加 --force。');
    process.exit(4);
  }
  if (fs.existsSync(target)) {
    const bak = target + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(target, bak);
    console.log('旧表已留底: ' + bak);
    if (FORCE) {
      let old = null;
      try { old = JSON.parse(fs.readFileSync(target, 'utf8')); }
      catch (e) {
        console.error('REFUSED: 旧表不是合法 JSON，无法保留未知顶层键（旧文件原样还在，未改）：' + e.message);
        console.error('  确认要丢掉手工数据就先把旧表改名移走，再重跑 --write。');
        process.exit(5);
      }
      const m = mergeTable(old, table);
      table = m.table;
      if (m.keptKeys.length) console.log('保留未知顶层键: ' + m.keptKeys.join(' / ') + '（派生不管这些，覆盖会静默打掉对应门）');
      if (m.keptImages.length) {
        console.log('保留旧条目 ' + m.keptImages.length + ' 条（不在本次候选面，多为 _ 目录/deck 或已移走的图）: '
          + m.keptImages.slice(0, 5).join('、') + (m.keptImages.length > 5 ? ' …' : ''));
      }
    }
  }
  fs.writeFileSync(target, JSON.stringify(table, null, 1), 'utf8');
  console.log('已写入: ' + target);
}

function selftest() {
  const cases = [
    ['产品图', '', []],
    ['厂区实景', '', ['厂区']],
    ['厂区实拍', '', ['厂区']],
    ['A-音视频工程数据线', '', ['音视频工程数据线', '音视频', '数据线']],
    ['01-江西基地-办公楼', '', ['江西基地', '办公楼']],
    ['B-HDMI与舞台音响线', '', ['HDMI', '舞台音响线', '音响线', '舞台音响']],
    ['A01-3.5转双莲花音频线', '', ['3.5转双莲花音频线', '音频线']],
    ['F-网线钳-水晶头-综合布线', '', ['网线钳', '水晶头', '综合布线']],
    ['示例企业B配图37', '示例企业B', []],
    ['示例企业B配图1', '示例企业B', []],
    ['下载', '', ['下载']],
    ['1', '', []],
  ];
  let fail = 0;
  for (const [seg, short, expect] of cases) {
    const got = words(seg, short, true);
    const ok = JSON.stringify(got) === JSON.stringify(expect);
    if (!ok) { fail++; console.log('  FAIL ' + seg + ' → ' + JSON.stringify(got) + ' 期望 ' + JSON.stringify(expect)); }
    else console.log('  PASS ' + seg + ' → ' + JSON.stringify(got));
  }
  let total = cases.length;
  const one = (label, cond) => {
    total++;
    if (cond) { console.log('  PASS ' + label); return; }
    fail++; console.log('  FAIL ' + label);
  };
  const t = deriveTable('测', [path.join('x', '示例企业B配图1.jpg')], 'x', '2026-10-29');
  one('纯序号名不猜标签（留空并计入 untagged）',
    t.table.images['示例企业B配图1.jpg'].tags.length === 0 && t.untagged.length === 1);

  // 合并覆写（1105）：--force 不许打掉手加的图文一致/自动选图，也不许丢不在候选面的旧条目
  const oldT = {
    _说明: 'old', _synonyms: { 四代: ['欲兔四代'] },
    images: { 'keep.png': { tags: ['旧'], banned: false }, 'deck/slide-01.png': { tags: ['PPT'], banned: false } },
    '图文一致': { 映射: { 四代: ['A'] } }, '自动选图': { 选图策略: '标签' },
  };
  const newT = { _说明: 'new', _synonyms: {}, images: { 'keep.png': { tags: ['新'], banned: false }, 'n.png': { tags: ['新图'] } } };
  const m = mergeTable(oldT, newT);
  one('合并保留未知顶层键（图文一致/自动选图）', !!m.table['图文一致'] && !!m.table['自动选图']);
  one('合并保留非空 _synonyms', JSON.stringify(m.table._synonyms) === JSON.stringify({ 四代: ['欲兔四代'] }));
  one('images 以本次派生为准（keep.png 用新 tags）', JSON.stringify(m.table.images['keep.png'].tags) === JSON.stringify(['新']));
  one('不在候选面的旧条目保留（_PPT素材 类不许被冲掉）', !!m.table.images['deck/slide-01.png'] && m.keptImages.length === 1);
  one('无旧表时原样返回派生表', mergeTable(null, newT).table === newT);
  one('_说明 用本次派生值', m.table._说明 === 'new');
  console.log('\n自测：' + (total - fail) + '/' + total + ' 通过');
  process.exit(fail ? 1 : 0);
}

if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest();
  else main();
}

module.exports = { words, deriveTable, mergeTable };
