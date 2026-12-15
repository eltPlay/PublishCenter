#!/usr/bin/env node
// test-docscan.js —— 「按日期找稿」分层扫描的回归测试（2026-12-02）。
//
// 为什么要有：1101 起 产物库/文档 按 企业/YYYY-MM 分层。2026-12-02 示例企业A 17 篇里
// 头条 2 篇漏进对照池（check_toutiao_dup 只扫第一层），sq-pool/example_b-pool 也有同型。
// 本夹具造一个临时工作空间，证明：
//   ① lib/docscan.js 能找到第一层、企业/月份、企业/批次三层；
//   ② 不误扫 Agent记忆库 等系统目录；
//   ③ includeOps 能扫 _运营/<子类>/<月份>；
//   ④ check_toutiao_dup.scanArticles 能看到归档后的头条稿；
//   ⑤ 三个调用方源码真的接进 docscan（不是只写文档）。
// 不碰真实产物库；临时目录结束后删除。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { iterDocMd } = require('../lib/docscan');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  → ' + detail : '')); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docscan-test-'));
try {
  const doc = path.join(tmp, '产物库', '文档');
  const layout = path.join(tmp, 'products-layout.json');
  const write = (rel, text = 'x') => {
    const p = path.join(doc, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, 'utf8');
    return p;
  };
  write('示例企业A/2026-11/示例企业A-头条1-20261130.md');
  write('示例企业A/_批次/旧批次/示例企业A-旧稿-20261001.md');
  write('示例企业D-第一层-20261130.md');
  write('Agent记忆库/索引-20261130.md');
  write('_运营/映射台账/2026-11/映射-20261130.md');
  fs.writeFileSync(layout, JSON.stringify({ enterprises: { 示例企业A: ['示例企业A'], 示例企业D: ['示例企业D'] } }), 'utf8');

  const names = (arr) => arr.map((p) => path.relative(doc, p).replace(/\\/g, '/')).sort();
  let got = names(iterDocMd('*.md', doc, { layoutFile: layout }));
  check('第一层 + 企业/月份 都能扫到', got.includes('示例企业D-第一层-20261130.md') && got.includes('示例企业A/2026-11/示例企业A-头条1-20261130.md'), JSON.stringify(got));
  check('企业/_批次 第三层能扫到', got.includes('示例企业A/_批次/旧批次/示例企业A-旧稿-20261001.md'), JSON.stringify(got));
  check('不误扫 Agent记忆库', !got.some((x) => x.startsWith('Agent记忆库/')), JSON.stringify(got));
  check('默认不扫 _运营', !got.some((x) => x.startsWith('_运营/')), JSON.stringify(got));

  got = names(iterDocMd('*.md', doc, { layoutFile: layout, includeOps: true }));
  check('includeOps=true 扫 _运营/<子类>/<月份>', got.includes('_运营/映射台账/2026-11/映射-20261130.md'), JSON.stringify(got));

  const { scanArticles } = require('./check_toutiao_dup');
  const fixedDir = path.join(tmp, 'fixture-doc');
  const p = path.join(fixedDir, '示例企业A', '2026-11', '示例企业A-头条归档-20261130.md');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '---\nplatform: 今日头条\nenterprise: 示例企业A\ntitle: 归档后的头条稿\ndate: 2026-11-30\n---\n正文\n', 'utf8');
  const arts = scanArticles(fixedDir);
  check('check_toutiao_dup 能看到归档后的头条稿（旧实现只扫第一层会 0 篇）',
    arts.length === 1 && arts[0].title === '归档后的头条稿' && arts[0].file.includes('2026-11/'), JSON.stringify(arts));

  const src = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
  for (const [name, rel] of [
    ['sq-pool-index', 'sq-pool-index.js'],
    ['chunzi_pool_index', 'example_b_pool_index.js'],
    ['check_toutiao_dup', 'check_toutiao_dup.js'],
  ]) {
    const t = src(rel);
    check(name + ' 已接 lib/docscan（源码断言，防回退）', t.includes("require('../lib/docscan')") && t.includes('iterDocMd('), rel);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n自测：${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);