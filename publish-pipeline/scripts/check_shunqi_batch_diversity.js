#!/usr/bin/env node
'use strict';
// check_shunqi_batch_diversity.js —— 顺企批次「同质化」体检（1124 用户定，治重复度 18-31）
//
// 为什么（1124 取证）：11-11 那批产品重复度 18-31，标题只占一半原因，另一半是同批内容太像：
//   · 同一个产品词一天出 10-18 条（示例企业A1 1125「AI导购」18 条）；
//   · 标题句式三类里一类占 83%（1126/1127）；
//   · 图注后缀同一句出现 201/210 次（1127 全是「AI生成示意图，非本项目实景」）；
//   · 拓展阅读问句 210 篇只有 16 种（1127）。
// 判级：**只有两条判 error**（图注变体 <3、同产品词 >8），其余只报黄——
//   创作侧能不能把拓展阅读写出 100 种问句，不该拦发布；拦住它只会让夜班卡死。
//
// 用法：
//   node publish-pipeline/scripts/check_shunqi_batch_diversity.js --file <批次.json>
//   node publish-pipeline/scripts/check_shunqi_batch_diversity.js --date 20261125
// 退出码：0 通过（可能有 warn），2 有 error，1 读不到批次
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const args = process.argv.slice(2);
const pick = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const FILE = pick('--file');
const DATE = pick('--date');
const OUT = path.join(ROOT, '临时文件', 'shunqi-diversity-' + (DATE || path.basename(String(FILE || 'adhoc')).replace(/\.json$/, '')) + '.json');

const CAP_RE = /示意图：[^\n（(]*[（(]([^）)]{4,40})[）)]/;
const EXT_RE = /\*\*拓展阅读\*\*[^\n]*\n+\s*问[：:]\s*([^\n]{5,60})/;
const NOTE_RE = /\*\*特别说明\*\*[：:]?\s*([^\n]{10,120})/;

function shapeOf(t) {
  const s = String(t || '');
  if (/_/.test(s)) return 'C_underscore';
  if (/厂家|推荐|方案|服务/.test(s)) return 'B_keyword_suffix';
  return 'A_space3';
}
function count(arr, fn) {
  const m = new Map();
  for (const x of arr) { const k = fn(x); if (k) m.set(k, (m.get(k) || 0) + 1); }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

function loadBatches() {
  if (FILE) {
    const p = path.isAbsolute(FILE) ? FILE : path.join(ROOT, FILE);
    return [{ name: path.basename(p), items: JSON.parse(fs.readFileSync(p, 'utf8')) }];
  }
  if (!DATE || !/^\d{8}$/.test(DATE)) throw new Error('需要 --file 或 --date');
  const mmdd = DATE.slice(4);
  const dir = path.join(ROOT, 'publish-pipeline', 'input');
  const out = [];
  for (const f of fs.readdirSync(dir).filter((n) => new RegExp('^example_a-' + mmdd + '-.*\\.json$').test(n))) {
    const p = path.join(dir, f);
    const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (Array.isArray(arr)) out.push({ name: f, items: arr });
  }
  return out;
}

let batches;
try { batches = loadBatches(); } catch (e) { console.log('ERROR: ' + e.message); process.exit(1); }
if (!batches.length) { console.log('NOTHING-TO-CHECK'); process.exit(0); }

const report = { at: new Date().toISOString(), date: DATE || null, batches: {} };
let errs = 0, warns = 0;

for (const b of batches) {
  const items = b.items;
  if (!items.length) continue;
  const byEnt = new Map();
  for (const it of items) {
    const e = String(it.enterprise || '');
    if (!byEnt.has(e)) byEnt.set(e, []);
    byEnt.get(e).push(it);
  }
  const entReport = {};
  const entReportCovers = {};
  for (const [ent, arr] of byEnt) {
    const probs = [];
    // ① 同账号同一产品词（keywords[0]）条数
    const kw = count(arr, (it) => (it.keywords || [])[0] || '');
    const kwMax = kw[0] || ['', 0];
    if (kwMax[1] > 12) { errs++; probs.push(`E 同产品词「${kwMax[0]}」${kwMax[1]} 条（上限 12＝账号日量的 10%）——换产品线拆批`); }
    else if (kwMax[1] > 8) { warns++; probs.push(`W 同产品词「${kwMax[0]}」${kwMax[1]} 条（≥9 开始同质化）`); }
    // ② 标题句式分布
    const shapes = count(arr, (it) => shapeOf(it.title));
    const share = shapes.length ? shapes[0][1] / arr.length : 0;
    if (share > 0.8) { warns++; probs.push(`W 标题句式「${shapes[0][0]}」占 ${Math.round(share * 100)}%（>80% 同模子）`); }
    // ③ 图注变体（error：少于 3 种＝整批一句图注；跑过 sq_caption_rotate 就不会命中）
    const caps = count(arr, (it) => { const m = String(it.content || '').match(CAP_RE); return m ? m[1] : ''; });
    if (caps.length && caps.length < 3) { errs++; probs.push(`E 图注只有 ${caps.length} 种——先跑 sq_caption_rotate.js --apply`); }
    else if (caps.length && caps[0][1] / arr.length > 0.5) { warns++; probs.push(`W 图注「${caps[0][0]}」占 ${Math.round(caps[0][1] / arr.length * 100)}%`); }
    // ④ 拓展阅读问句唯一率
    const ext = count(arr, (it) => { const m = String(it.content || '').match(EXT_RE); return m ? m[1] : ''; });
    const extUnique = ext.length / arr.length;
    if (ext.length && extUnique < 0.5) { warns++; probs.push(`W 拓展阅读问句仅 ${ext.length} 种 / ${arr.length} 篇（${Math.round(extUnique * 100)}%）`); }
    // ⑤ 特别说明最长重复
    const notes = count(arr, (it) => { const m = String(it.content || '').match(NOTE_RE); return m ? m[1] : ''; });
    if (notes.length && notes[0][1] > 30) { warns++; probs.push(`W 特别说明同一句出现 ${notes[0][1]} 次`); }
    // ⑥ 产品稿首图来源（1124 客户原话「主图可以设置三张」）：AI 抽象示意图占比过高就报
    const prod = arr.filter((it) => it.shunqiType === 'product');
    if (prod.length) {
      const idxOf = new Map(arr.map((it, i) => [it, i]));
      const cover = count(prod, (it) => {
        // 1125 修正：适配器封面＝images[_batchIdx % 4]（0907 轮转，coverIndex 优先），不是 images[0]；
        //   旧算法把「首图」当封面，会把 AI 占比算高/算错。
        const imgs = it.images || [];
        const ci = Number.isInteger(it.coverIndex) ? it.coverIndex : (imgs.length ? (idxOf.get(it) || 0) % imgs.length : 0);
        const first = String(imgs[ci] || '');
        if (first.includes('_AI生成')) return 'AI示意图';
        if (first.includes('_PPT素材')) return 'PPT素材';
        return '实拍/共享库';
      });
      const ai = (cover.find(([k]) => k === 'AI示意图') || [, 0])[1];
      if (ai / prod.length > 0.5) { warns++; probs.push(`W 产品稿首图 ${ai}/${prod.length} 是 AI 抽象示意图（客户点名主图重要，优先 PPT/实拍）`); }
      entReportCovers[ent] = Object.fromEntries(cover);
    }
    // ⑦ 参数模板分布（1124 客户原话「参数这些最好也可以设置上」）：全账号一个模板＝等于没分产品线
    const tpl = count(prod, (it) => it.shunqiCsTpl || '(未指定)');
    // 1125：详情参数（高级参数）模板已按产品线分——主要参数仍单模板时不再判负，只有两者都单才报。
    const detailTpl = count(prod, (it) => it.shunqiDetailTpl || '(未指定)');
    if (tpl.length === 1 && detailTpl.length < 2 && prod.length >= 10) { warns++; probs.push(`W 产品稿参数模板全都用「${tpl[0][0]}」——按产品线分模板才叫设置上`); }

    entReport[ent] = {
      n: arr.length, kwTop: kw.slice(0, 3), shapes: Object.fromEntries(shapes), caps: caps.length ? caps[0] : null,
      extUnique, notesTop: notes[0] || null, covers: entReportCovers[ent] || {}, problems: probs,
    };
    const tag = probs.some((p) => p.startsWith('E')) ? 'FAIL' : (probs.length ? 'WARN' : 'OK');
    console.log(`${tag} ${b.name} ${ent} n=${arr.length}`);
    probs.forEach((p) => console.log('   ' + p));
  }
  report.batches[b.name] = entReport;
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 1), 'utf8');
console.log(`\nRESULT err=${errs} warn=${warns} -> ${OUT}`);
process.exit(errs ? 2 : 0);