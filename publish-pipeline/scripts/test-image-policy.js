#!/usr/bin/env node
'use strict';
/** 新配图策略的红绿回归：未审、媒体隔离、媒体收紧、视觉重复、段落顺序、容量与预览。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmrfTolerant } = require('./test-cleanup');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'image-policy-test-'));
const ENT = '测试审核企业';
const configFile = path.join(tmp, 'policy.json');
const baselineFile = path.join(tmp, 'baseline.json');
fs.writeFileSync(configFile, JSON.stringify({
  version: 1,
  review: { defaultStatus: 'pending', legacyStatus: 'legacy_approved', autoPickStatuses: ['approved', 'legacy_approved'], manualPending: 'warn' },
  similarity: { maxDistance: 9 },
  enterprises: { [ENT]: {
    baseline: true,
    targets: { geo_media: { legacyMode: 'hidden_list', manualPending: 'warn' } },
    mediaRules: { 媒体B: { exclude_name_contains: ['媒体B禁'] } },
  } },
}), 'utf8');
fs.writeFileSync(baselineFile, JSON.stringify({ enterprises: { [ENT]: [
  'old.jpg', 'design.jpg', 'assembly.jpg', 'test.jpg', 'a.png', 'a-copy.png', 'b.png', '媒体B禁.jpg', 'hidden-ban.jpg',
] } }), 'utf8');
process.env.IMAGE_POLICY_CONFIG_FILE = configFile;
process.env.IMAGE_POLICY_BASELINE_FILE = baselineFile;
const im = require('../lib/image-match');
const policy = require('../lib/image-policy');
const preflight = require('../lib/image-preflight');
const dir = path.join(im.IMG_ROOT, ENT);
fs.mkdirSync(dir, { recursive: true });
const tags = ['车间', '洁净车间'];
const labels = {
  images: {
    'old.jpg': { tags: ['审核主题', '车间'] }, 'new.jpg': { tags: ['审核主题', '车间'] },
    'pending.jpg': { tags: ['审核主题', '车间'], review_status: 'pending' },
    'needs.jpg': { tags: ['审核主题', '车间'], review_status: 'needs_review' },
    'design.jpg': { tags: ['车间', '设计'] }, 'assembly.jpg': { tags: ['车间', '装配'] }, 'test.jpg': { tags: ['车间', '检测'] },
    'a.png': { tags }, 'a-copy.png': { tags }, 'b.png': { tags },
    '媒体B禁.jpg': { tags }, 'hidden-ban.jpg': { tags },
    'cover-only.jpg': { tags: ['图位主题'] }, 'body-only.jpg': { tags: ['图位主题'] },
  },
  _synonyms: {},
  媒体稿配图: { 禁用: ['hidden-ban.jpg'], 隐晦可用: ['old.jpg'] },
};
fs.writeFileSync(path.join(dir, '配图标签.json'), JSON.stringify(labels), 'utf8');
fs.writeFileSync(path.join(dir, '配图审核.json'), JSON.stringify({ images: {
  'new.jpg': { status: 'approved', reviewer: '测试员', media: ['媒体A'] },
  '媒体B禁.jpg': { status: 'approved', reviewer: '测试员' },
  'cover-only.jpg': { status: 'approved', reviewer: '测试员', slots: ['cover'] },
  'body-only.jpg': { status: 'approved', reviewer: '测试员', slots: ['body0'] },
} }), 'utf8');
fs.writeFileSync(path.join(dir, '配图视觉索引.json'), JSON.stringify({ images: {
  'a.png': { dhash: '0000000000000000', sha256: 'a' },
  'a-copy.png': { dhash: '0000000000000000', sha256: 'b' },
  'b.png': { dhash: 'ffffffffffffffff', sha256: 'c' },
} }), 'utf8');
for (const name of Object.keys(labels.images)) fs.writeFileSync(path.join(dir, name), 'fixture');

let pass = 0;
function chk(name, fn) {
  try { fn(); pass++; console.log('PASS ' + name); }
  catch (e) { console.error('FAIL ' + name + ' → ' + e.stack); process.exitCode = 1; }
}
function names(r) { return r.picks.map((p) => p.name); }

chk('历史基线图保留，基线外新图与显式 pending 不进自动池', () => {
  const r = im.pick({ enterprise: ENT, platform: 'shunqi', title: '审核主题', keywords: ['审核主题'], count: 1 });
  assert.deepStrictEqual(names(r), ['old.jpg']);
});
chk('needs_review 人工点名判负，不是只提示', () => {
  const r = im.check({ enterprise: ENT, platform: 'shunqi', title: '审核主题', images: ['needs.jpg'] });
  assert(!r.ok && r.errors.some((e) => e.code === 'IMAGE_NEEDS_REVIEW'), JSON.stringify(r));
});
chk('媒体A审核可选中，媒体B不继承', () => {
  const a = im.pick({ enterprise: ENT, platform: 'geo_media', media: '媒体A', title: '审核主题', keywords: ['审核主题'], count: 3 });
  assert(names(a).includes('new.jpg'), names(a));
  const b = im.pick({ enterprise: ENT, platform: 'geo_media', media: '媒体B', title: '审核主题', keywords: ['审核主题'], count: 3 });
  assert(!names(b).includes('new.jpg'), names(b));
});
chk('媒体隐晦禁用优先级高于历史基线', () => {
  const r = im.pick({ enterprise: ENT, platform: 'geo_media', media: '媒体A', title: '车间', count: 5 });
  assert(!names(r).includes('hidden-ban.jpg'));
});
chk('媒体B独立收紧能判 PLATFORM_TIGHTEN', () => {
  const r = im.check({ enterprise: ENT, platform: 'geo_media', media: '媒体B', title: '车间', images: ['媒体B禁.jpg'] });
  assert(r.errors.some((e) => e.code === 'PLATFORM_TIGHTEN'), JSON.stringify(r.errors));
});
chk('文件名不同但画面近似：同篇判重、批级按簇累计', () => {
  const one = im.check({ enterprise: ENT, platform: 'shunqi', title: '车间', images: ['a.png', 'a-copy.png'] });
  assert(one.errors.some((e) => e.code === 'IMAGE_VISUAL_DUP'), JSON.stringify(one.errors));
  const items = Array.from({ length: 4 }, () => ({ images: ['a.png', 'a-copy.png', 'b.png'] }));
  const batch = im.batchReuse(items, { enterprise: ENT, platform: 'shunqi' });
  assert(batch.errors.some((e) => e.code === 'IMAGE_CLUSTER_REUSED'), JSON.stringify(batch.errors));
});
chk('段落选图命中对应段，返回仍按 IMG0/1/2 顺序', () => {
  const body = '## 装配\n装配工位逐步留痕。\n<!--IMG0-->\n## 设计\n先把车间设计参数定清。\n<!--IMG1-->\n## 检测\n出厂前做功能检测。\n<!--IMG2-->';
  const r = im.pick({ enterprise: ENT, platform: 'shunqi', title: '车间生产', keywords: ['车间'], body,
    slots: ['body0', 'body1', 'body2'], count: 3 });
  assert.deepStrictEqual(r.picks.map((p) => p.slot), ['body0', 'body1', 'body2'], JSON.stringify(r.picks));
  assert.strictEqual(r.picks[0].name, 'assembly.jpg');
  assert.strictEqual(r.picks[1].name, 'design.jpg');
  assert.strictEqual(r.picks[2].name, 'test.jpg');
  const written = preflight.writePreview({ request: { enterprise: ENT, platform: 'shunqi', title: '车间生产', body }, result: r,
    out: path.join(tmp, 'preview.html') });
  const report = JSON.parse(fs.readFileSync(written.jsonPath, 'utf8'));
  assert.deepStrictEqual(report.picks.map((p) => p.slot), ['body0', 'body1', 'body2']);
  assert(fs.readFileSync(written.htmlPath, 'utf8').includes('发前选图单'));
});
chk('安全容量按已审相关图实算，未审图不算补位', () => {
  const r = im.estimateCapacity([{ title: '审核主题', keywords: ['审核主题'], count: 3 }], { enterprise: ENT, platform: 'geo_media', media: '媒体B' });
  assert(r.totalShortage > 0, JSON.stringify(r));
  assert(r.rows[0].visualTotal > 0);
});
chk('dhash 汉明距离逐位计算，不能漏掉每 nibble 的第 2 位', () => {
  assert.strictEqual(policy.hamming('2', '0'), 1);
  assert.strictEqual(policy.hamming('f', '0'), 4);
});
chk('封面/正文图位审核范围在实际多图位共选时生效', () => {
  const r = im.pick({ enterprise: ENT, platform: 'shunqi', title: '图位主题', keywords: ['图位主题'],
    slots: ['cover', 'body0'], count: 2 });
  assert.strictEqual(r.picks.length, 2, JSON.stringify(r.picks));
  assert.strictEqual(r.picks.find((p) => p.slot === 'cover').name, 'cover-only.jpg');
  assert.strictEqual(r.picks.find((p) => p.slot === 'body0').name, 'body-only.jpg');
});
chk('审核文件损坏不能回退成未启用策略', () => {
  const file = path.join(dir, '配图审核.json');
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{bad json', 'utf8');
  policy.clearCache();
  const r = im.check({ enterprise: ENT, platform: 'shunqi', title: '审核主题', images: ['old.jpg'] });
  assert(!r.ok && r.errors.some((e) => e.code === 'IMAGE_NEEDS_REVIEW'), JSON.stringify(r));
  fs.writeFileSync(file, good, 'utf8'); policy.clearCache();
});
chk('策略文件缺失时旧图也不能静默放行', () => {
  const good = fs.readFileSync(configFile, 'utf8');
  fs.unlinkSync(configFile); policy.clearCache();
  const r = im.check({ enterprise: ENT, platform: 'shunqi', title: '审核主题', images: ['old.jpg'] });
  assert(!r.ok && r.errors.some((e) => e.code === 'IMAGE_NEEDS_REVIEW'), JSON.stringify(r));
  fs.writeFileSync(configFile, good, 'utf8'); policy.clearCache();
});
console.log(`image-policy 回归：${pass} 通过 / ${process.exitCode ? '有失败' : '0 失败'}`);
// 1130：容忍式清理（宿主 safe-delete 按单轮删除量拦批删；清理抛异常会把全过的用例判红）
rmrfTolerant(dir, ENT);
rmrfTolerant(tmp, '临时策略文件');
