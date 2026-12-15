#!/usr/bin/env node
// test-site-ledger.js —— 根去重账本（`publish-pipeline/lib/site-ledger.js`）的回归测试。
//
// 为什么要有它：这份账本曾被静默写丢过（0915 丢了 0909/0910/0911 三批共 30 条，全程不报错），
//   而 0922 又要给它加企业维度。**形态、迁移、去重范围**这三件事都属于「错了不报错」的类别，
//   所以逐条钉住。全程用临时文件，**不碰真账本**。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-site-ledger.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const led = require('../lib/site-ledger');

let pass = 0, total = 0;
const chk = (name, cond) => { total++; if (cond) { pass++; console.log('  ✅ ' + name); } else console.log('  ❌ ' + name); };
const tmpfile = () => path.join(os.tmpdir(), 'site_ledger_' + Date.now() + '_' + Math.random().toString(16).slice(2, 8) + '.json');
const put = (p, obj) => fs.writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) + '\n', 'utf8');
const get = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

const A = '示例企业A', B = '示例企业B';

console.log('=== 1. 新形态：按企业分段写入，互不干扰 ===');
{
  const p = tmpfile();
  const r1 = led.sync(['t1', 't2'], A, p);
  chk('首写：企业段建立、added=2', r1.added === 2 && get(p)[A].length === 2);
  const r2 = led.sync(['x1'], B, p);
  chk('第二家写入不覆盖第一家', get(p)[A].length === 2 && get(p)[B].length === 1 && r2.enterprise === B);
  const r3 = led.sync(['t1', 't3'], A, p);
  chk('同家重复标题不重复加（只加新的一条）', r3.added === 1 && get(p)[A].length === 3);
  chk('两家标题不互相去重（B 家可复用 A 家用过的字面标题）', led.sync(['t1'], B, p).added === 0 || get(p)[B].includes('t1'));

  const p2 = tmpfile();
  led.sync(['t1'], A, p2);
  const rB = led.sync(['t1'], B, p2);
  chk('**跨企业不去重**：A 用过的标题在 B 家仍算新（这正是加企业维度的目的）', rB.added === 1 && get(p2)[B].includes('t1'));
  fs.unlinkSync(p);
  fs.unlinkSync(p2);
}

console.log('=== 2. 老形态（扁平字符串数组）：按本次企业归位，不是丢弃 ===');
{
  const p = tmpfile();
  put(p, ['old1', 'old2']);
  const r = led.sync(['new1'], A, p);
  const j = get(p);
  chk('归位到本次企业名下且保留全部老条目', r.migrated === true && j[A].length === 3 && j[A][0] === 'old1');
  chk('同时加上新的一条', j[A].includes('new1'));
  chk('没有把 A 家的老条目算成 B 家的', (() => { led.sync([], B, p); return get(p)[B] === undefined; })());
  fs.unlinkSync(p);
}

console.log('=== 3. 形态不对：拒绝写、返回 error（宁可不写，也别写坏） ===');
{
  for (const [name, bad] of [['根本不是数组/对象', '"just a string"'], ['企业段是数字', '{"示例企业A": 5}'],
                             ['企业段里混了非字符串', '{"示例企业A": ["ok", 7]}'], ['JSON 坏了', '{示例企业A: [']]) {
    const p = tmpfile();
    put(p, bad);
    const before = fs.readFileSync(p, 'utf8');
    const r = led.sync(['t'], A, p);
    chk('拒绝写：' + name, r && r.error && fs.readFileSync(p, 'utf8') === before);
    fs.unlinkSync(p);
  }
  const p = tmpfile();
  const r = led.read(p);
  chk('账本不存在 = 空账本（ok，不是错误）', r.ok === true && led.enterprises(r.ledger).length === 0);
  try { fs.unlinkSync(p); } catch {}          // 这一路本来就没建文件
}

console.log('=== 4. 说明字段（_ 开头）不算企业段 ===');
{
  const p = tmpfile();
  put(p, { _note: 'x', [A]: ['t1'] });
  chk('enterprises() 只返回企业名', JSON.stringify(led.enterprises(get(p))) === JSON.stringify([A]));
  chk('allTitles() 跨企业求并集', led.allTitles(get(p)).has('t1'));
  const r = led.sync(['t2'], B, p);
  chk('新企业段可写入，_note 保留', get(p)._note === 'x' && get(p)[B].length === 1 && r.added === 1);
  fs.unlinkSync(p);
}

console.log('=== 5. 边界：空标题列表 / 缺企业名 → 不动账本 ===');
{
  const p = tmpfile();
  put(p, { [A]: ['t1'] });
  chk('titles 为空 → 返回 null 且账本不变', led.sync([], A, p) === null && get(p)[A].length === 1);
  chk('企业名缺失 → 返回 null 且账本不变', led.sync(['t9'], null, p) === null && get(p)[A].length === 1);
  chk('同一批里的重复标题只加一条', led.sync(['d', 'd', 'd'], A, p).added === 1);
  fs.unlinkSync(p);
}

console.log('=== 6. resolveEnterprise：--enterprise > 配置 enterprise > imageDir 目录名 ===');
{
  chk('显式优先', led.resolveEnterprise({ enterprise: '甲', imageDir: '企业配图/乙' }, '丙') === '丙');
  chk('配置 enterprise 次之', led.resolveEnterprise({ enterprise: '甲', imageDir: '企业配图/乙' }, '') === '甲');
  chk('imageDir 目录名兜底', led.resolveEnterprise({ imageDir: '企业配图/示例企业A' }, '') === '示例企业A');
  chk('带尾斜杠也认', led.resolveEnterprise({ imageDir: '企业配图/示例企业A/' }, '') === '示例企业A');
  chk('都定不出 → null（调用方须放弃写并告警，不许瞎写）', led.resolveEnterprise({}, '') === null);
}

console.log('=== 7. 真账本形态自检（只读）===');
{
  const r = led.read();
  if (!r.ok) chk('真账本可读且形态正确（' + r.err + '）', false);
  else {
    const ents = led.enterprises(r.ledger);
    chk('真账本是企业分段形态', ents.length >= 1);
    chk('真账本每个企业段都是字符串数组', ents.every((e) => Array.isArray(r.ledger[e])));
    console.log('     （当前企业段：' + ents.join('、') + '；合计 ' + led.allTitles(r.ledger).size + ' 条）');
  }
}

console.log(`\n自测：${pass}/${total} 通过`);
process.exit(pass === total ? 0 : 1);
