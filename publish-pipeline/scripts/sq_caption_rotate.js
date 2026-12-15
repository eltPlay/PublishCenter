#!/usr/bin/env node
'use strict';
// sq_caption_rotate.js —— 顺企批次图注后缀轮换（1124 用户定，治「重复度」：同一句图注在 210 篇里出现 201 次）
//
// 为什么：顺企平台的「重复度」把全站稿件两两比对；我们 210 篇/天共用一句
//   「（AI生成示意图，非本项目实景）」，等于每篇都带一段一模一样的文本。
//   轮换后缀不影响语义（仍是「示意图 / AI 生成 / 非本项目实景」三要素），只把措辞摊开。
// 判据不变量：图注行仍以「示意图：」开头（1029 定：AI 图下 260 字内必须有「示意图」字样，
//   正本＝工具脚本/check_draft_spec.py 的 ai_placeholder_caption 检查），本脚本只改括号里的措辞。
//
// 用法：
//   node publish-pipeline/scripts/sq_caption_rotate.js --date 20261125            # 演练
//   node publish-pipeline/scripts/sq_caption_rotate.js --date 20261125 --apply    # 落盘（批次 JSON + md 存档）
//   node publish-pipeline/scripts/sq_caption_rotate.js --file <批次.json> --apply
// 幂等：同一 id 每次算出的变体相同，重复跑不会继续变；已是变体之一的原样保留。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const PP = path.join(ROOT, 'publish-pipeline');
const DOC = path.join(ROOT, '产物库', '文档');

const args = process.argv.slice(2);
const pick = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const DATE = pick('--date');
const FILE = pick('--file');
const APPLY = args.includes('--apply');

// 六个变体：三要素齐全（示意图 / AI 生成 / 非本项目实景），措辞不同
const VARIANTS = [
  '（AI生成示意图，非本项目实景）',
  '（AI 生成的示意图，非本项目实景）',
  '（示意图由 AI 生成，非本项目实景）',
  '（AI 绘制的示意图，非本项目实景）',
  '（AI 合成示意图，非本项目实景）',
  '（内容示意图由 AI 生成，非本项目实景）',
];
const CAP_RE = /示意图：[^\n（(]*[（(]([^）)]{4,40})[）)]/g;
const KNOWN = new Set(VARIANTS.map((v) => v.slice(1, -1)));

function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h; }

// 把一段文本里所有图注后缀换成该 id 选定的变体；篇内按出现序号再错开，避免 3 条一模一样
function rotate(text, seed) {
  let n = 0;
  return String(text || '').replace(CAP_RE, (m, inner) => {
    const base = m.slice(0, m.length - inner.length - 2); // 「示意图：xxx」
    const idx = (hash(seed) + n++) % VARIANTS.length;
    // 已经是我方变体之一的也要统一成目标变体（换口径时能收敛）；
    // 1209：非 AI 图注（自制讲解页/截图/素材）不动，别再被轮换成「AI 生成」。
    if (!KNOWN.has(inner.trim())
      && !((/AI|生成|绘制|合成|实景/.test(inner)) && !/自制|讲解页|截图|素材/.test(inner))) return m;
    return base + VARIANTS[idx];
  });
}

function loadBatches() {
  if (FILE) {
    const p = path.isAbsolute(FILE) ? FILE : path.join(ROOT, FILE);
    return [{ file: p, items: JSON.parse(fs.readFileSync(p, 'utf8')) }];
  }
  if (!DATE || !/^\d{8}$/.test(DATE)) throw new Error('需要 --date YYYYMMDD 或 --file <批次>');
  const mmdd = DATE.slice(4);
  const out = [];
  for (const f of fs.readdirSync(path.join(PP, 'input')).filter((n) => new RegExp('^example_a-' + mmdd + '-.*\\.json$').test(n))) {
    const p = path.join(PP, 'input', f);
    const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (Array.isArray(arr)) out.push({ file: p, items: arr });
  }
  return out;
}

let touched = 0, captions = 0;
const batches = loadBatches();
for (const b of batches) {
  for (const it of b.items) {
    const before = String(it.content || '');
    const c2 = rotate(before, it.id + '|c');
    const h2 = rotate(String(it.html || ''), it.id + '|h');
    if (c2 !== before) {
      touched++;
      captions += (String(it.content).match(CAP_RE) || []).length;
      if (APPLY) { it.content = c2; it.html = h2; }
    }
  }
  if (APPLY) fs.writeFileSync(b.file, JSON.stringify(b.items, null, 1) + '\n', 'utf8');
}

// md 存档：按（enterprise,title）找到对应条目，套同一变体
let mdTouched = 0;
if (APPLY) {
  const byKey = new Map();
  for (const b of batches) for (const it of b.items) byKey.set(String(it.enterprise) + '\u0000' + String(it.title), it);
  for (const f of fs.readdirSync(DOC).filter((n) => n.endsWith('.md') && /顺企网/.test(n))) {
    const p = path.join(DOC, f);
    const s = fs.readFileSync(p, 'utf8');
    const m = s.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) continue;
    const t = (m[1].match(/^title:\s*(.+)$/m) || [])[1];
    const e = (m[1].match(/^enterprise:\s*(.+)$/m) || [])[1];
    if (!t || !e) continue;
    const it = byKey.get(e.trim() + '\u0000' + t.replace(/^["']|["']$/g, '').trim());
    if (!it) continue;
    const s2 = rotate(s, it.id + '|c');
    if (s2 !== s) { fs.writeFileSync(p, s2, 'utf8'); mdTouched++; }
  }
}

console.log(`批次文件 ${batches.length} 个，涉及条目 ${touched}，图注行 ${captions}，md 改写 ${mdTouched}` + (APPLY ? '（已写入）' : '（演练，加 --apply 落盘）'));