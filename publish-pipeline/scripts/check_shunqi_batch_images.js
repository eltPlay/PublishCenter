#!/usr/bin/env node
// check_shunqi_batch_images.js —— 顺企批次配图复用门（1123 定）
//
// 为什么：1123 批次实测示例企业A1 79/120 篇、示例企业A3 42/60 篇在同账号同批用了同一张图，
//   44 张连主图槽位都撞；md2batch 不做图片复用检查，发布后才发现，已发稿又不能重投。
//   这里把「成批前检查」做成机器门：同账号同批每张图 >2 次＝硬违规；封面重复＝警告
//   （--strict-covers 时也算违规），因为封面是列表第一眼，重复最刺眼。
//
// 用法：
//   node publish-pipeline/scripts/check_shunqi_batch_images.js --date 20261123
//   node ... --date 20261123 --ent a1 --json
//   node ... --file publish-pipeline/input/example_a-1123-示例企业A1-sq.json
//   --max-per-image 2     同一张图在同一账号同批最多出现次数（默认 2，硬违规线）
//   --allow-cover-dup    封面重复只警告（默认封面必须同批唯一，1123 计划口径）
//   --json                输出机器可读 JSON
// 退出码：0=合格（可能有封面重复警告）/ 1=有硬违规 / 2=参数或读文件错误 / 3=没有扫到批次
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const INPUT = path.join(ROOT, 'publish-pipeline', 'input');
const ENT = { net: '示例企业A', a1: '示例企业A1', a2: '示例企业A2', a3: '示例企业A3', a4: '示例企业A4' };

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : def;
}
const dateRaw = String(arg('date', '')).trim();
const date = dateRaw.replace(/-/g, '');
const entArg = String(arg('ent', 'all')).toLowerCase();
const maxPerImage = Number(arg('max-per-image', '2'));
const strictCovers = !process.argv.includes('--allow-cover-dup');
const asJson = process.argv.includes('--json');
const fileArg = arg('file', '');
const outArg = String(arg('out', '')).trim();

if ((!date || !/^\d{8}$/.test(date)) && !fileArg) {
  console.error('USAGE: node check_shunqi_batch_images.js --date YYYYMMDD [--ent net|a1|a3|all] [--max-per-image 2] [--allow-cover-dup] [--json [--out <file>]]');
  process.exit(2);
}
if (!Number.isFinite(maxPerImage) || maxPerImage < 1) {
  console.error('--max-per-image 必须是正整数');
  process.exit(2);
}
const wantEnts = entArg === 'all' ? Object.values(ENT) : [ENT[entArg] || entArg];

const mmdd = date.slice(4);
let files = [];
if (fileArg) {
  files = [path.resolve(fileArg)];
} else {
  if (!fs.existsSync(INPUT)) { console.error('input 目录不存在: ' + INPUT); process.exit(2); }
  files = fs.readdirSync(INPUT)
    .filter((n) => new RegExp('^example_a-' + mmdd + '-.+-sq\\.json$').test(n))
    .map((n) => path.join(INPUT, n));
}
if (!files.length) {
  console.log('NO-BATCH date=' + (date || fileArg));
  process.exit(3);
}

function entOfFile(file) {
  const base = path.basename(file);
  const m = base.match(/^example_a-\d{4}-(.+)-sq\.json$/);
  return m ? m[1] : '';
}
function loadItems(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(raw) ? raw : (raw.items || []);
}
const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();

const accounts = [];
for (const file of files) {
  const ent = entOfFile(file);
  if (wantEnts.length && !wantEnts.includes(ent)) continue;
  const items = loadItems(file);
  if (!items.length) continue;

  const use = new Map();      // image -> count
  const articles = new Map(); // image -> Set(item index)
  const covers = [];
  items.forEach((it, idx) => {
    const imgs = Array.isArray(it.images) ? it.images.map(norm).filter(Boolean) : [];
    const seen = new Set();
    for (const im of imgs) {
      use.set(im, (use.get(im) || 0) + 1);
      if (!articles.has(im)) articles.set(im, new Set());
      articles.get(im).add(idx);
      seen.add(im);
    }
    // 适配器封面轮转：显式 coverIndex 优先，否则 _batchIdx（批次序号）% images.length
    if (imgs.length) {
      const ci = Number.isInteger(it.coverIndex) ? it.coverIndex : idx % imgs.length;
      covers.push({ idx, ent, image: imgs[((ci % imgs.length) + imgs.length) % imgs.length], title: String(it.title || '').slice(0, 40) });
    }
  });

  const overLimit = [...use.entries()].filter(([, n]) => n > maxPerImage).map(([image, n]) => ({ image, uses: n }));
  const repeats = [...use.entries()].filter(([, n]) => n > 1);
  const articlesAffected = new Set();
  for (const [image] of repeats) for (const i of articles.get(image) || []) articlesAffected.add(i);
  const coverUse = new Map();
  for (const c of covers) coverUse.set(c.image, (coverUse.get(c.image) || 0) + 1);
  const coverDup = [...coverUse.entries()].filter(([, n]) => n > 1).map(([image, n]) => ({
    image, uses: n,
    items: covers.filter((c) => c.image === image).map((c) => ({ idx: c.idx, title: c.title })),
  }));
  const distinct = use.size;
  const dupUses = [...use.values()].reduce((a, n) => a + Math.max(0, n - 1), 0);

  accounts.push({
    ent, file: path.basename(file), items: items.length,
    distinct, dupUses, articlesAffected: articlesAffected.size,
    overLimit, coverDup,
    hardFail: overLimit.length > 0 || (strictCovers && coverDup.length > 0),
    warn: coverDup.length > 0 && !strictCovers,
  });
}

if (!accounts.length) {
  console.log('NO-BATCH 匹配到文件但没有目标账号的条目');
  process.exit(3);
}

const hard = accounts.filter((a) => a.hardFail);
const warns = accounts.filter((a) => a.warn);
if (asJson) {
  const text = JSON.stringify({ date, maxPerImage, strictCovers, accounts, hardFail: hard.length, warn: warns.length }, null, 1);
  if (outArg) fs.writeFileSync(outArg, text, 'utf8');
  console.log(text);
} else {
  for (const a of accounts) {
    console.log(`IMG ${a.ent} items=${a.items} distinct=${a.distinct} dupUses=${a.dupUses} articlesAffected=${a.articlesAffected} over${maxPerImage}=${a.overLimit.length} coverDup=${a.coverDup.length}${a.hardFail ? ' [FAIL]' : a.warn ? ' [WARN]' : ' [OK]'}`);
    for (const o of a.overLimit.slice(0, 8)) console.log(`  OVER ${o.uses}x ${path.basename(o.image)}`);
    for (const o of a.coverDup.slice(0, 8)) console.log(`  COVER ${o.uses}x ${path.basename(o.image)}`);
  }
  if (hard.length) {
    const bits = hard.map((a) => `${a.ent}:over${maxPerImage}=${a.overLimit.length},coverDup=${a.coverDup.length}`);
    console.log(`RESULT FAIL hard=${hard.length}（每张图同账号同批 >${maxPerImage} 次${strictCovers ? '，或封面重复' : ''}）${bits.join('；')} —— 换同 scene 的下一张再成批`);
  }
  else if (warns.length) console.log('RESULT WARN 无硬违规，但封面有重复（--allow-cover-dup 模式）');
  else console.log('RESULT PASS');
}
process.exit(hard.length ? 1 : 0);