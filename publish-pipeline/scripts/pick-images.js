#!/usr/bin/env node
'use strict';
/**
 * pick-images.js —— 配图匹配器的命令行入口（判据正本＝lib/image-match.js）。
 *
 * 用途：
 *   1. 人工试跑：给一篇文章的标题/关键词/小标题，看会挑哪 3 张、每张为什么；
 *   2. 成批前置检：--check 校验 md 里手写的 images 是否踩 banned / 与主题零交集；
 *   3. 批级重复检：--batch 读批次 JSON，看同一张图在整批里被用了几次。
 *
 * 用法（中文参数建议走 --file，避开 Windows 命令行代码页）：
 *   node pick-images.js --pick  --enterprise 示例企业D --platform shunqi --title "..." --keywords "a,b" --outline "..."
 *   node pick-images.js --check --enterprise 示例企业D --platform zhihu --title "..." --images "a.png,b.jpg"
 *   node pick-images.js --batch --enterprise 示例企业D --platform shunqi --batch-file publish-pipeline/input/ld-1028-sq.json
 *   node pick-images.js --pick --file 临时文件/img-req.json --json
 *
 * 退出码：0＝通过；1＝有 error（门禁判负）；2＝参数错误。
 */
const fs = require('fs');
const path = require('path');
const im = require('../lib/image-match');
const preflight = require('../lib/image-preflight');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function readRequest() {
  let req;
  const f = arg('file');
  if (typeof f === 'string' && fs.existsSync(f)) {
    req = JSON.parse(fs.readFileSync(f, 'utf8'));
  } else {
    req = {
      enterprise: arg('enterprise', ''),
      platform: arg('platform', ''),
      media: arg('media', ''),
      articleType: arg('article-type', ''),
      title: arg('title', ''),
      keywords: arg('keywords', ''),
      outline: arg('outline', ''),
      body: arg('body', ''),
      images: arg('images', ''),
      count: Number(arg('count', 3)),
    };
  }
  const bodyFile = arg('body-file', req.bodyFile || '');
  if (typeof bodyFile === 'string' && bodyFile && fs.existsSync(bodyFile)) req.body = fs.readFileSync(bodyFile, 'utf8');
  req.media = req.media || req.mediaName || '';
  req.articleType = req.articleType || req.topic || '';
  if (!req.slots && req.slot) req.slots = [req.slot];
  return req;
}

function main() {
  const req = readRequest();
  const json = !!arg('json');
  const mode = arg('pick') ? 'pick' : arg('check') ? 'check' : arg('batch') ? 'batch' : '';
  if (!mode) {
    console.error('用法：node pick-images.js --pick|--check|--batch [参数]；详见文件头');
    process.exit(2);
  }
  if (!req.enterprise) {
    console.error('缺少 --enterprise');
    process.exit(2);
  }

  if (mode === 'pick') {
    const usageFiles = req.usageFiles || [];
    const usage = usageFiles.length ? im.buildUsage(usageFiles, req.usageDays || 14) : (req.usage || {});
    const r = im.pick({ ...req, usage });
    const previewPath = arg('preview', '');
    if (previewPath) {
      const written = preflight.writePreview({ request: req, result: r, out: previewPath });
      console.log('发前选图单：' + written.htmlPath);
      console.log('机器核验单：' + written.jsonPath);
    }
    if (!json) {
      if (!r.ok) { console.log('⚠ ' + r.reason); process.exit(1); }
      console.log(`标签表：${r.table}`);
      r.picks.forEach((p, i) => {
        const why = p.hits.length ? p.hits.map((h) => `${h.tag}(${h.where}+${h.s})`).join('、') : '无命中';
        console.log(`${p.slot || (i === 0 ? '封面' : '正文' + i)} ${p.name}  分=${p.score}  段落分=${p.sectionTopicScore || 0}  审核=${p.review && p.review.status}  近 14 天用过 ${p.usage} 次  ${why}`);
      });
      if (r.fallback) console.log(r.reason === 'NO_ELIGIBLE_IMAGE'
        ? '⚠ 没有已审核且适用当前目标的候选：一张不给；先审图或补图'
        : '⚠ 已审图库无主题命中：按现行口径一张不给（可 AI 生成补图或裸发）');
    } else {
      console.log(JSON.stringify(r, null, 2));
    }
    if (arg('preview', '') && r.fallback) process.exit(1);
    process.exit(r.ok ? 0 : 1);
  }

  if (mode === 'check') {
    const r = im.check(req);
    if (!json) {
      console.log(`标签表：${req.enterprise} / 最高相关分 ${r.best}`);
      r.scores.forEach((s) => console.log(`  ${s.name}  分=${s.score}`));
      r.warns.forEach((w) => console.log(`  ⚠ ${w.code} ${w.image || ''} ${w.msg}`));
      r.errors.forEach((e) => console.log(`  ✖ ${e.code} ${e.image || ''} ${e.msg}`));
      console.log(r.ok ? (r.errors.length ? '' : '✅ 通过') : '🚫 未通过');
    } else {
      console.log(JSON.stringify(r, null, 2));
    }
    process.exit(r.ok ? 0 : 1);
  }

  // batch
  const bf = arg('batch-file');
  if (typeof bf !== 'string' || !fs.existsSync(bf)) {
    console.error('--batch 需要 --batch-file <批次 JSON 路径>');
    process.exit(2);
  }
  const j = JSON.parse(fs.readFileSync(bf, 'utf8'));
  const items = Array.isArray(j) ? j : (j.items || []);
  const r = im.batchReuse(items, req);
  if (!json) {
    console.log(`可用图 ${r.available} 张，本批 ${items.length} 篇，单图上限 ${r.limit} 次`);
    r.warns.forEach((w) => console.log(`  ⚠ ${w.image} 用了 ${w.count} 次`));
    r.errors.forEach((e) => console.log(`  ✖ ${e.image} 用了 ${e.count} 次（上限 ${e.limit}）`));
    console.log(r.ok ? '✅ 通过' : '🚫 未通过');
  } else {
    console.log(JSON.stringify(r, null, 2));
  }
  process.exit(r.ok ? 0 : 1);
}

main();
