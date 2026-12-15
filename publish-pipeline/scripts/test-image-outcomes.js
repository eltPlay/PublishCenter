#!/usr/bin/env node
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const out = require('../lib/image-outcomes');
const policy = require('../lib/image-policy');
const { rmrfTolerant } = require('./test-cleanup');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'image-outcomes-test-'));
let pass = 0;
function chk(name, fn) {
  try { fn(); pass++; console.log('PASS ' + name); }
  catch (e) { console.error('FAIL ' + name + ' → ' + e.stack); process.exitCode = 1; }
}
const payload = {
  backendId: 123, topic: 'factory', policyVersion: 'p1',
  imageEvidence: [{ source: 'A4贝壳/oy-a.jpg', copied: 'b0101-1.jpg', sha256: 'hash-a', dhash: 'd' }],
  images: ['b0101-1.jpg'],
};
const byTitle = { 测试稿: payload };
chk('通过只记当前媒体观察，携带原图/哈希/策略版本', () => {
  const rows = out.buildRecords({ enterprise: '示例企业F', date: '2026-11-24', byTitle,
    tasks: [{ taskId: 1, title: '测试稿', mediaName: '媒体A', statusText: '已发布', resultUrl: 'https://x' }] });
  assert.strictEqual(rows[0].attribution, 'observed_pass');
  assert.strictEqual(rows[0].attributionScope, 'current_media_only');
  assert.strictEqual(rows[0].images[0].source, 'A4贝壳/oy-a.jpg');
  assert.strictEqual(rows[0].policyVersion, 'p1');
});
chk('泛化内容不适合不归因图片', () => {
  assert.strictEqual(out.attribution({ statusText: '已拒稿', reason: '内容不适合' }).kind, 'not_attributed');
  assert.strictEqual(out.reviewActions(out.buildRecords({ enterprise: 'x', date: '2026-11-24', byTitle,
    tasks: [{ taskId: 2, title: '测试稿', statusText: '已拒稿', reason: '内容不适合' }] })).length, 0);
});
chk('多原因模板含图片营销也不自动怪图片', () => {
  const a = out.attribution({ statusText: '已拒稿', reason: '标题广告/正文联系方式/软文特征/图片营销/尾部推广不符规范' });
  assert.strictEqual(a.kind, 'ambiguous');
});
chk('明确图片违规生成待复核，台账重写按事件去重', () => {
  const file = path.join(tmp, 'ledger.jsonl');
  const tasks = [{ taskId: 3, title: '测试稿', mediaName: '媒体A', statusText: '已拒稿', rejectReason: '图片涉嫌违规' }];
  const first = out.writeOutcomeLedger({ root: tmp, enterprise: '示例企业F', date: '2026-11-24', byTitle, tasks, outFile: file });
  assert.strictEqual(first.reviewActions.length, 1);
  assert.strictEqual(first.reviewActions[0].image, 'oy-a.jpg');
  out.writeOutcomeLedger({ root: tmp, enterprise: '示例企业F', date: '2026-11-24', byTitle, tasks, outFile: file });
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
  assert.strictEqual(lines.length, 1);
  const ent = '测试图片结果企业';
  const dir = path.join(policy.WS_ROOT, '企业配图', ent);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const files = out.applyReviewActions(first.reviewActions.map((x) => ({ ...x, enterprise: ent })));
    const review = JSON.parse(fs.readFileSync(files[0], 'utf8'));
    assert.strictEqual(review.images['oy-a.jpg'].status, 'needs_review');
    assert.strictEqual(review.images['oy-a.jpg'].sha256, 'hash-a');
    // 文件名相同但内容已换：旧哈希证据不得误伤新图。
    fs.writeFileSync(files[0], JSON.stringify({ images: { 'oy-a.jpg': { status: 'approved', sha256: 'new-hash' } } }), 'utf8');
    out.applyReviewActions(first.reviewActions.map((x) => ({ ...x, enterprise: ent })));
    const after = JSON.parse(fs.readFileSync(files[0], 'utf8'));
    assert.strictEqual(after.images['oy-a.jpg'].status, 'approved');
  } finally { rmrfTolerant(dir, ent); }   // 1130：容忍式清理，见 test-cleanup.js
});
chk('媒体台账/手动导入真实接线未丢（防函数在、没人调用）', () => {
  const root = path.join(__dirname, '..', '..');
  const media = fs.readFileSync(path.join(root, '.workbuddy', 'skills', 'geo-article-publish', 'scripts', 'media_publish.js'), 'utf8');
  const manual = fs.readFileSync(path.join(root, '.workbuddy', 'skills', 'geo-article-publish', 'scripts', 'backend_manual_import.js'), 'utf8');
  assert(media.includes('imageOutcomes.writeOutcomeLedger'), 'media_publish 没调用结果台账');
  assert(media.includes('--learn-image-review'), '明确图片复核没有显式开关');
  assert((manual.match(/imageEvidence: it\.imageEvidence/g) || []).length >= 2, '手动导入两个分支未都保留图片证据');
});
console.log(`image-outcomes 回归：${pass} 通过 / ${process.exitCode ? '有失败' : '0 失败'}`);
rmrfTolerant(tmp, '临时结果台');   // 1130：容忍式，见 test-cleanup.js
