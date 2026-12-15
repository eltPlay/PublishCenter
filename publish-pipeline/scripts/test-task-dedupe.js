// test-task-dedupe.js —— publish-pipeline/lib/task-dedupe.js 的回归自测（1019 立）。
//
// 立它的缘由：`media_publish.js ledger` 在小租户（订单总数 < 一页 50）会把同一页翻 6 次，
//   示例企业D当天 5 单被登成 30 单——台账是交付物，行数错＝交付错，而且全程不报错。
//   修完之后如果没有夹具，下次改这段翻页逻辑照样会静默回归（本仓元规则：没有校验器的规则等于没生效）。
//
// 两条变异例（第 9、10 项）是故意把判据拆掉再断言它「会红」——
//   只测「修好了」不测「拆掉会红」的探针，本身可能就是什么都没验的假绿灯。
//
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-task-dedupe.js
// 已挂 selfcheck「1r. 运行台账回归测试」

'use strict';

const path = require('path');
const { dedupeTasks, taskKey } = require(path.join(__dirname, '..', 'lib', 'task-dedupe.js'));

let pass = 0, fail = 0;
function check(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + '\n     期望 ' + w + '\n     实得 ' + g); }
}

// 造一批「同一张列表被翻了 6 页」的行：5 个任务 × 6 页
const five = [1222, 1223, 1224, 1225, 1226].map((id) => ({
  id, articleId: id - 1200, mediaName: id === 1225 || id === 1226 ? '列举网(可指定地区)' : '某媒体',
  createdAt: '2026-10-19 07:20:0' + (id % 10), statusText: '待处理',
}));
const sixPages = [];
for (let p = 0; p < 6; p++) sixPages.push(...five.map((t) => ({ ...t })));

console.log('== 1. 小租户：后台忽略 page、每页同一批 ==');
const r1 = dedupeTasks(sixPages);
check('5 单 × 6 页 → 正好 5 行（1019 实测形状：曾登成 30 行）', r1.rows.length, 5);
check('被丢掉的是 25 行重复', r1.stats.dropped, 25);
check('入/出行数都记账（防「静默少行」无人知）', [r1.stats.in, r1.stats.out], [30, 5]);

console.log('== 2. 正常分页：不重叠的行一律保留 ==');
const distinct = [];
for (let i = 1; i <= 15; i++) distinct.push({ id: 2000 + i, createdAt: '2026-10-19 07:00:' + i });
check('15 张互不相同的单 → 15 行，一行不少', dedupeTasks(distinct).rows.length, 15);

console.log('== 3. 同 id 重复时保留首次出现 ==');
const dup = [{ id: 9, statusText: '待处理' }, { id: 9, statusText: '已发布' }];
check('留下的是第一行（顺序稳定，不去后台取第二次）', dedupeTasks(dup).rows[0].statusText, '待处理');

console.log('== 4. 没有 id 的行：按 articleId+媒体+时间 回退 ==');
const alt = [
  { articleId: 55, mediaName: '列举网(可指定地区)', createdAt: '2026-10-19 07:20:01' },
  { articleId: 55, mediaName: '列举网(可指定地区)', createdAt: '2026-10-19 07:20:01' },
];
check('三项完全相同的两行 → 并成 1', dedupeTasks(alt).rows.length, 1);

console.log('== 5. 同篇同媒体的两张真单（0921 事故形状）不能被并掉 ==');
const twoReal = [
  { articleId: 55, mediaName: '列举网(可指定地区)', createdAt: '2026-10-19 07:20:01' },
  { articleId: 55, mediaName: '列举网(可指定地区)', createdAt: '2026-10-19 07:31:44' },
];
check('提交时间不同 → 保留 2 行（并掉就会把重复投放藏起来）', dedupeTasks(twoReal).rows.length, 2);

console.log('== 6. 认不出身份的行：宁可留重复也不静默丢单 ==');
const unknown = [{ title: '没有主键的行' }, { title: '没有主键的行' }, { id: 3 }];
const r6 = dedupeTasks(unknown);
check('两条无键行原样保留 + 1 条有键行 = 3', r6.rows.length, 3);
check('无键计数如实上报（noKey=2）', r6.stats.noKey, 2);

console.log('== 7. 边界：空数组 / 非对象元素不抛异常 ==');
check('空数组 → 0 行', dedupeTasks([]).rows.length, 0);
check('undefined → 0 行（不炸）', dedupeTasks(undefined).rows.length, 0);
check('混入 null / 字符串 → 原样保留、不抛', dedupeTasks([null, 'x', { id: 1 }]).rows.length, 3);

console.log('== 8. taskKey 本身 ==');
check('id 优先于 taskId', taskKey({ id: 7, taskId: 8 }), 'id:7');
check('只有 taskId 时用 taskId', taskKey({ taskId: 8 }), 'id:8');
check('id=0 不算身份、改用 taskId（1113 修：未映射拒稿行 id 全填 0，旧判据会把 12 单并成 1 行）', taskKey({ id: 0, taskId: 2170 }), 'id:2170');
check('id=0 且无 taskId → 退回 alt', taskKey({ id: 0, articleId: 1, mediaName: 'm', createdAt: 't' }), 'alt:1|m|t');
check('id 为空串不算身份（防「全是空串被并成一堆」）', taskKey({ id: '', articleId: 1, mediaName: 'm', createdAt: 't' }), 'alt:1|m|t');
check('什么都没有 → null（交给上层原样保留）', taskKey({ title: 'x' }), null);

console.log('== 9. 变异例 A：把去重拆成直通，断言必须能红 ==');
const identity = (rows) => ({ rows, stats: { in: rows.length, out: rows.length, dropped: 0, noKey: 0 } });
check('直通实现下 6 页同批＝30 行（＝1019 事故现场，说明这条断言不是恒真）', identity(sixPages).rows.length, 30);
check('而去重实现给出 5 行（两者必须不同，否则测试本身没电）', dedupeTasks(sixPages).rows.length !== identity(sixPages).rows.length, true);

console.log('== 10. 变异例 B：回退键去掉 createdAt，两张真单会被误并 ==');
const keyWithoutTime = (t) => 'alt:' + t.articleId + '|' + t.mediaName;
const merged = [];
const seen = new Set();
for (const t of twoReal) { const k = keyWithoutTime(t); if (seen.has(k)) continue; seen.add(k); merged.push(t); }
check('去掉 createdAt → 2 张真单被并成 1（证明 createdAt 是必需项）', merged.length, 1);
check('带 createdAt 的现行实现 → 仍是 2 行', dedupeTasks(twoReal).rows.length, 2);

console.log('');
console.log(`自测：${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);
