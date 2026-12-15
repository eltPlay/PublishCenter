#!/usr/bin/env node
// scripts/sq_requeue_blocked.js —— 把顺企「核验未命中」的 blocked 条目改回待发（retry），交 SqPubWorker 清。
//
// 为什么单独一条脚本（1113 定「机检不赌提示词遵从」）：重发是对外动作，班规默认「不重投同标题」，
// 所以必须由**人**显式点名才动；脚本默认只打印，加 --apply 才落账。
//
// 用法：
//   node publish-pipeline/scripts/sq_requeue_blocked.js --date 20261124                      # 预演：列清单与总数
//   node publish-pipeline/scripts/sq_requeue_blocked.js --date 20261124 --ids <id1,id2> --apply
//   node publish-pipeline/scripts/sq_requeue_blocked.js --date 20261124 --apply             # 整批
// 判据：只动「当天批次里 status=blocked」的条目；done 的一律不碰；改完逐条断言 status=retry、retry=0。
// 前置：先跑 sq_recheck_blocked.js <日期>，确认这些条目后台查无（否则重发＝重复上线）。
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const PP = path.join(ROOT, 'publish-pipeline');
const PROGRESS = path.join(PP, 'progress.json');
const args = process.argv.slice(2);
// i >= 0：脚本自带用法示例就是 `--date 20261124` 打头，i > 0 会把它当「没给」而回落 20261124（1125 实测空转/查错日期）
const pick = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const DATE = pick('--date') || '20261124';
const APPLY = args.includes('--apply');
const IDS = (pick('--ids') || '').split(',').map((s) => s.trim()).filter(Boolean);
const mmdd = DATE.slice(4);

const progress = JSON.parse(fs.readFileSync(PROGRESS, 'utf8'));
const files = fs.readdirSync(path.join(PP, 'input')).filter((n) => new RegExp('^example_a-' + mmdd + '-.*\\.json$').test(n));
const targets = [];
for (const f of files) {
  for (const it of JSON.parse(fs.readFileSync(path.join(PP, 'input', f), 'utf8'))) {
    const k = it.enterprise + ':' + it.id + ':shunqi';
    const p = progress[k];
    if (!p || p.status !== 'blocked') continue;
    if (IDS.length && !IDS.includes(it.id)) continue;
    targets.push({ k, it, p });
  }
}
if (!targets.length) { console.log('NOTHING-TO-DO（没有可改的 blocked 条目；done 的一律不碰）'); process.exit(0); }
for (const { it, p } of targets) console.log((APPLY ? 'REQUEUE ' : 'dry     ') + it.enterprise + ' ' + it.id + ' ' + it.title + ' :: retry=' + (p.retry || 0));
console.log('TOTAL ' + targets.length + (APPLY ? ' 将改回 retry' : ' 篇（预演，加 --apply 才落账）'));
if (!APPLY) process.exit(0);
for (const t of targets) {
  t.p.status = 'retry';
  t.p.retry = 0;
  t.p.requeuedBy = 'manual requeue ' + new Date().toISOString().slice(0, 16);
  t.p.ts = Date.now();
  if (t.p.status !== 'retry' || t.p.retry !== 0) throw new Error('断言失败：' + t.k);
}
fs.writeFileSync(PROGRESS, JSON.stringify(progress, null, 2) + '\n', 'utf8');
console.log('APPLIED ' + targets.length + ' -> progress.json（worker 下一哨会自动清；跑完记得用 sq_recheck_blocked.js 复核）');