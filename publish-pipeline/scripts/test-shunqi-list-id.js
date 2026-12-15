#!/usr/bin/env node
// test-shunqi-list-id.js —— 顺企「提交后只认新增 ID」的夹具（1102 B1）。
//
// 两个真实会赔钱的方向都要钉住：
//   ① 同前缀的旧稿不能被当成刚提交的那篇（旧实现按 title.slice(0,12) 找第一行，
//      关键词补写会落到旧稿上、回填旧 pro_id）；
//   ② 平台把标题里的违禁词换掉后，新稿照样要认出来（旧实现全标题 includes ⇒ 找不到
//      ⇒ 成功稿记 blocked ⇒ 任务书改词重投 ⇒ 同内容重复上线）。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-shunqi-list-id.js
'use strict';
const assert = require('assert');
const sv = require('../lib/shunqi-verify');

let pass = 0;
const total = 12;
const t = (name, fn) => { fn(); pass++; console.log('  ok   ' + name); };

const row = (id, text) => ({ id: String(id), text });

t('同前缀旧稿在快照里、新稿不在 ⇒ 只认新 ID', () => {
  const rows = [
    row('9001', '广东示例企业A科技有限公司 官网建设服务 ID:9001 已发布'),
    row('9002', '广东示例企业A科技有限公司 官网建设服务（2026 版） ID:9002 审核中'),
  ];
  const r = sv.pickRow({ rows, beforeIds: ['9001'], title: '广东示例企业A科技有限公司 官网建设服务（2026 版）' });
  assert.strictEqual(r.row.id, '9002');
  assert.strictEqual(r.reason, 'new-id+title');
});

t('只有旧稿、没有新增 ⇒ 绝不认（旧实现会改掉旧稿）', () => {
  const rows = [row('9001', '广东示例企业A科技有限公司 官网建设服务 ID:9001 已发布')];
  const r = sv.pickRow({ rows, beforeIds: ['9001'], title: '广东示例企业A科技有限公司 官网建设服务' });
  assert.strictEqual(r.row, null);
  assert.strictEqual(r.reason, 'old-row-only');
});

t('平台删掉「最」⇒ 去词变体命中，不误判 blocked', () => {
  const rows = [row('9100', '示例企业A 优质官网建设 ID:9100 审核中')];
  const r = sv.pickRow({ rows, beforeIds: ['9001'], title: '示例企业A 最优质官网建设' });
  assert.strictEqual(r.row.id, '9100');
  assert.strictEqual(r.reason, 'new-id+title');
});

t('平台把标题换成完全不同的说法 ⇒ 新增只有一个时按 ID 认，不猜别的', () => {
  const rows = [row('9101', '示例企业A 企业建站服务 ID:9101 审核中')];
  const r = sv.pickRow({ rows, beforeIds: ['9001'], title: '示例企业A 最优质官网建设' });
  assert.strictEqual(r.row.id, '9101');
  assert.strictEqual(r.reason, 'new-id-only');
});

t('标题变体：标点/空格差异仍能匹配', () => {
  const rows = [row('9200', '示例企业A｜官网建设（2026） ID:9200 已发布')];
  const r = sv.pickRow({ rows, beforeIds: [], title: '示例企业A 官网建设 2026' });
  assert.strictEqual(r.row.id, '9200');
  assert.strictEqual(r.reason, 'new-id+title');
});

t('两个新增都对不上标题 ⇒ 不猜，返回 ambiguous', () => {
  const rows = [
    row('9301', '完全无关的标题甲 ID:9301 审核中'),
    row('9302', '完全无关的标题乙 ID:9302 审核中'),
  ];
  const r = sv.pickRow({ rows, beforeIds: ['9001'], title: '示例企业A 官网建设' });
  assert.strictEqual(r.row, null);
  assert.strictEqual(r.reason, 'new-id-ambiguous');
});

t('正式发布核验：新增行还是草稿 ⇒ 不算发布', () => {
  const rows = [row('9400', '示例企业A 官网建设 ID:9400 草稿')];
  const r = sv.pickRow({ rows, beforeIds: [], title: '示例企业A 官网建设', requirePublished: true });
  assert.strictEqual(r.row, null);
  assert.strictEqual(r.reason, 'draft-only');
});

t('草稿通道：同一行是草稿也要认（requirePublished=false）', () => {
  const rows = [row('9400', '示例企业A 官网建设 ID:9400 草稿')];
  const r = sv.pickRow({ rows, beforeIds: [], title: '示例企业A 官网建设' });
  assert.strictEqual(r.row.id, '9400');
});

t('快照失败（null）⇒ 降级按标题认，并如实标 title-only', () => {
  const rows = [row('9500', '示例企业A 官网建设 ID:9500 审核中')];
  const r = sv.pickRow({ rows, beforeIds: null, title: '示例企业A 官网建设' });
  assert.strictEqual(r.row.id, '9500');
  assert.strictEqual(r.reason, 'title-only');
});

t('标题变体：短标题不产生低区分度前缀（<6 字一律丢掉）', () => {
  assert.deepStrictEqual(sv.titleVariants('示例企业A'), []);
  assert.ok(sv.titleVariants('广东示例企业A科技有限公司官网建设与运营服务').length >= 2);
});

t('归一化不分全半角与中英文标点', () => {
  assert.strictEqual(sv.normTitle('ＡＢＣ　示例企业A（官网）'), sv.normTitle('abc 示例企业A 官网'));
});

t('列表行重复（tr 里嵌 li）按 ID 去重，不误判「多个新增」', () => {
  const rows = [
    row('9600', '示例企业A 官网建设 ID:9600 审核中'),
    row('9600', '示例企业A 官网建设 ID:9600 审核中'),
  ];
  const r = sv.pickRow({ rows, beforeIds: [], title: '示例企业A 官网建设' });
  assert.strictEqual(r.row.id, '9600');
  assert.strictEqual(r.reason, 'new-id+title');
});

console.log(`\ntest-shunqi-list-id：${pass}/${total} 通过`);
process.exit(pass === total ? 0 : 1);
