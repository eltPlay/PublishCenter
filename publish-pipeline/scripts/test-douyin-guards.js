#!/usr/bin/env node
// test-douyin-guards.js —— 抖音发布前硬线离线冒烟（1214 用户定稿：正文 ≤4000 字 / 图 ≤10 张）
// 只测 platforms/douyin.v4.js 的 prepareContent（图数截断 + 标题/正文门），
// 不开浏览器、不碰登录态、不真发——与 test-douyin.js（真实发布，需 WB_LIVE_PUBLISH=1）不同。
// 阈值正本＝publish-pipeline/rules/platform-rules.json 的 md2batch.limits.douyin；
// 本测试同时断言适配器实读值，防「规则改了、适配器没跟」。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const adapter = require('../platforms/douyin.v4.js');
const { prepareContent, DOUYIN_LIMITS } = adapter._internals;

let total = 0;
let pass = 0;
function check(name, cond, detail) {
  total++;
  if (cond) { pass++; console.log('  PASS ' + name); }
  else console.log('  FAIL ' + name + (detail ? ' —— ' + detail : ''));
}

// 临时配图（内容不重要，存在即可；prepareContent 只做 existsSync 过滤）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-guards-'));
const imgs = [];
for (let i = 0; i < 11; i++) {
  const p = path.join(tmp, 't' + i + '.png');
  fs.writeFileSync(p, Buffer.from('89504e470d0a1a0a', 'hex'));
  imgs.push(p);
}
const logLines = [];
const log = (s) => logLines.push(String(s));

console.log('\nA. 实读阈值（正本 rules/platform-rules.json）');
check('body_max = 4000', DOUYIN_LIMITS.body_max === 4000, String(DOUYIN_LIMITS.body_max));
check('image_max = 10', DOUYIN_LIMITS.image_max === 10, String(DOUYIN_LIMITS.image_max));

console.log('\nB. 字数门');
let r = prepareContent({ title: '标题', content: '字'.repeat(4000), images: imgs.slice(0, 10) }, log);
check('4000 字通过（边界）', r.body.length === 4000, String(r.body.length));
let threw = '';
try {
  prepareContent({ title: '标题', content: '字'.repeat(4001), images: imgs.slice(0, 10) }, log);
} catch (e) { threw = e.message; }
check('4001 字被拦（超 4000 上限）', /超 4000 上限/.test(threw), threw);

console.log('\nC. 图数（现有机制＝按上限截断）');
logLines.length = 0;
r = prepareContent({ title: '标题', content: '正文', images: imgs.slice(0, 10) }, log);
check('10 图通过（边界）', r.imgs.length === 10, String(r.imgs.length));
logLines.length = 0;
r = prepareContent({ title: '标题', content: '正文', images: imgs.slice(0, 11) }, log);
check('11 图按上限截断到 10', r.imgs.length === 10, String(r.imgs.length));
check('截断有日志（不静默）', logLines.some((l) => /超上限 10/.test(l)), logLines.join(' | '));

console.log('\nD. 原有下限不放松');
threw = '';
try { prepareContent({ title: '标题', content: '正文', images: [] }, log); } catch (e) { threw = e.message; }
check('0 图仍被拦（至少 1 张配图）', /至少 1 张配图/.test(threw), threw);
threw = '';
try { prepareContent({ title: '标题', content: '', images: imgs.slice(0, 1) }, log); } catch (e) { threw = e.message; }
check('空正文仍被拦', /正文为空/.test(threw), threw);

for (const p of imgs) { try { fs.unlinkSync(p); } catch (e) { /* ignore */ } }
try { fs.rmdirSync(tmp); } catch (e) { /* ignore */ }

console.log('\n' + pass + '/' + total + ' 通过');
process.exit(pass === total ? 0 : 1);
