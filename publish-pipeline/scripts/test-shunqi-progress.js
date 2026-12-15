#!/usr/bin/env node
/**
 * test-shunqi-progress.js —— 顺企「当日目标/已发/剩余」判据的回归（1112 新增）
 *
 * 为什么要有：`lib/shunqi-progress.js` 是记账脚本与交付底账**共用**的唯一算法，1112 把归日判据
 * 从「按批次号」改成「按实际发布日（ts）」，而改之前全仓没有任何测试碰过 summarize——
 * 一份被两处消费、又能左右「今天还差几篇」的判据在无网状态下改动，本身就是在赌。
 *
 * 覆盖的都是这次真会踩的形状：跨零点拆分、补发归到发布日、无 ts 的老条目回退、
 * paused 账号不占别人额度、超发不出现负数、以及两种日期写法必须同解
 * （ledger 传 `20261112`、底账传 `2026-11-12`，不同解就会两套账）。
 *
 * 纯内存夹具：不读 progress.json、不碰 auth-state，跑多久都不会影响真实账。
 * 用法：runtime\node\node.exe publish-pipeline\scripts\test-shunqi-progress.js
 * 退码：0＝全过；1＝有失败。
 */
'use strict';
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const { summarize, fromWorkspace, ymd } = require(path.join(ROOT, 'publish-pipeline', 'lib', 'shunqi-progress.js'));

// ts 一律用**本地时间**构造，免得测试结论跟着机器时区漂
const at = (y, m, d, h) => new Date(y, m - 1, d, h, 30, 0).getTime();

let passed = 0, failed = 0;
function check(name, fn) {
  return (async () => {
    try {
      fn();
      console.log('  ok   ' + name);
      passed++;
    } catch (e) {
      console.log('  FAIL ' + name + ' — ' + (e && e.message));
      failed++;
    }
  })();
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (a !== b) throw new Error(msg + '（期望 ' + b + '，实际 ' + a + '）'); }

// 夹具目标表：示例企业A 30、示例企业A1 120；示例企业A2 暂停（12+9）
const TARGET = {
  accounts: {
    '示例企业A': { product: 20, news: 10 },
    '示例企业A1': { product: 80, news: 40 },
    '示例企业A2': { product: 16, news: 9, paused: true },
  },
};
const done = (id) => ({ status: 'done', url: 'https://x/' + id + '.asp', ts: id.ts });

(async () => {
  const D = '2026-11-12';

  await check('① 基本盘：目标只算未暂停账号，已发按 ts 归日', () => {
    const prog = {
      '示例企业A:yy261112-shunqi-a:shunqi': { status: 'done', ts: at(2026, 11, 12, 9) },
      '示例企业A:yy261112-shunqi-b:shunqi': { status: 'done', ts: at(2026, 11, 12, 14) },
      '示例企业A1:yy261112-shunqi-c:shunqi': { status: 'done', ts: at(2026, 11, 12, 10) },
    };
    const s = summarize(TARGET, prog, D);
    eq(s.planned, 150, '目标应＝30+120（示例企业A2 暂停不计）');
    eq(s.done, 3, '已发');
    eq(s.remaining, 147, '剩余');
    assert(!s.accounts.includes('示例企业A2'), 'paused 账号不该出现在 accounts');
    assert(s.paused.includes('示例企业A2'), 'paused 名单该有示例企业A2');
  });

  await check('② 本次改动的核心：昨天批次的稿子今天发出去 ⇒ 记今天，不记批次那天', () => {
    const prog = {
      // 1111 实测形状：id 是 yy261109，ts 是 11-12
      '示例企业A:yy261109-shunqi-old:shunqi': { status: 'done', ts: at(2026, 11, 12, 10) },
      '示例企业A:yy261112-shunqi-new:shunqi': { status: 'done', ts: at(2026, 11, 12, 11) },
    };
    const s = summarize(TARGET, prog, D);
    eq(s.done, 2, '两条都该算 11-12 的已发');
    eq(s.batchTotal, 1, '旧口径只认批次号那条（保留作对照）');
    eq(s.needle, 'yy261112', 'needle 仍给旧口径用');
  });

  await check('③ 跨零点的轮次被拆到两天：各按各的 ts 计，不重复不遗漏', () => {
    const prog = {
      '示例企业A1:yy261112-shunqi-x:shunqi': { status: 'done', ts: at(2026, 11, 12, 23) },
      '示例企业A1:yy261112-shunqi-y:shunqi': { status: 'done', ts: at(2026, 11, 13, 0) },
    };
    eq(summarize(TARGET, prog, D).done, 1, '11-12 只该看到 23:30 那条');
    eq(summarize(TARGET, prog, '2026-11-13').done, 1, '11-13 只该看到 00:30 那条');
    // 旧口径对照：两条 key 都带 yy261112 ⇒ 11-12 看到 2 条、11-13 看到 0 条，
    // 零点后那一条在旧口径里属于「昨天那一轮」，11-13 当天的账上根本不出现。
    eq(summarize(TARGET, prog, D).batchTotal, 2, '旧口径 11-12 该看到整轮 2 条');
    eq(summarize(TARGET, prog, '2026-11-13').batchTotal, 0, '旧口径 11-13 一条都看不到');
  });

  await check('④ 没有 ts 的老条目 ⇒ 回退按批次号归日，历史账不凭空缩水', () => {
    const prog = {
      '示例企业A:yy261112-shunqi-legacy:shunqi': { status: 'done', url: 'https://x/legacy' },  // 老数据没 ts
      '示例企业A:yy261101-shunqi-older:shunqi': { status: 'done' },
    };
    const s = summarize(TARGET, prog, D);
    eq(s.done, 1, '只该认当天批次号那条');
    eq(s.dateDay, '2026-11-12', 'dateDay 回显归日');
  });

  await check('⑤ 重发同一篇只归最后一天（key 唯一，不会两天各记一次）', () => {
    const prog = {
      '示例企业A:yy261112-shunqi-r:shunqi': { status: 'done', ts: at(2026, 11, 14, 9) },  // ts 已被重发挪走
    };
    eq(summarize(TARGET, prog, '2026-11-12').done, 0, '11-12 不该还留着这笔');
    eq(summarize(TARGET, prog, '2026-11-14').done, 1, '11-14 收到这笔');
    eq(summarize(TARGET, prog, '2026-11-14').batchTotal, 0, '旧口径这时反而看不见它');
  });

  await check('⑥ 只有 done 计入：blocked / failed / retry 一律不进账', () => {
    const prog = {
      '示例企业A:yy261112-shunqi-a:shunqi': { status: 'done', ts: at(2026, 11, 12, 9) },
      '示例企业A:yy261112-shunqi-b:shunqi': { status: 'blocked', err: '审核时滞', ts: at(2026, 11, 12, 9) },
      '示例企业A:yy261112-shunqi-c:shunqi': { status: 'failed', err: '标题含价格', ts: at(2026, 11, 12, 9) },
      '示例企业A:yy261112-shunqi-d:shunqi': { status: 'retry', ts: at(2026, 11, 12, 9) },
    };
    eq(summarize(TARGET, prog, D).done, 1, '非 done 的三条不该计数');
  });

  await check('⑦ 超发不出现负数剩余（单日发爆额度时 remaining 归 0）', () => {
    const T = { accounts: { '示例企业A': { product: 1, news: 1 } } };
    const prog = {
      '示例企业A:yy261112-shunqi-a:shunqi': { status: 'done', ts: at(2026, 11, 12, 9) },
      '示例企业A:yy261112-shunqi-b:shunqi': { status: 'done', ts: at(2026, 11, 12, 10) },
      '示例企业A:yy261112-shunqi-c:shunqi': { status: 'done', ts: at(2026, 11, 12, 11) },
    };
    const s = summarize(T, prog, D);
    eq(s.done, 3, '已发如实反映 3 篇');
    eq(s.remaining, 0, '剩余不该是 -1');
    eq(s.detail[0].remaining, 0, '账号级也不该出负');
  });

  await check('⑧ 暂停账号自己的历史 done 落进 doneOther，不占参与账号的账', () => {
    const prog = {
      '示例企业A2:yy261112-shunqi-a:shunqi': { status: 'done', ts: at(2026, 11, 12, 9) },
      '示例企业A:yy261112-shunqi-b:shunqi': { status: 'done', ts: at(2026, 11, 12, 10) },
    };
    const s = summarize(TARGET, prog, D);
    eq(s.done, 1, '暂停账号不计入 done');
    eq(s.doneOther, 1, '但要能在 doneOther 里看到');
  });

  await check('⑨ 两种日期写法必须同解（ledger 传 20261112／底账传 2026-11-12）', () => {
    const prog = { '示例企业A:yy261112-shunqi-a:shunqi': { status: 'done', ts: at(2026, 11, 12, 9) } };
    const a = summarize(TARGET, prog, '20261112');
    const b = summarize(TARGET, prog, '2026-11-12');
    eq(a.done, b.done, 'done 随写法变化＝两套账');
    eq(a.remaining, b.remaining, 'remaining 随写法变化＝两套账');
    eq(ymd('20261112'), ymd('2026-11-12'), 'needle 不同解');
    eq(a.dateDay, b.dateDay, 'dateDay 不同解');
  });

  await check('⑩ 非顺企平台的条目不得混进顺企账（同 ts 同结构）', () => {
    const prog = {
      '示例企业A:yy261112-shunqi-a:shunqi': { status: 'done', ts: at(2026, 11, 12, 9) },
      '示例企业A:yy261112-toutiao-b:toutiao': { status: 'done', ts: at(2026, 11, 12, 9) },
      '示例企业A:yy261112-x:shunqi-v4': { status: 'done', ts: at(2026, 11, 12, 9) },
    };
    const s = summarize(TARGET, prog, D);
    assert(s.done >= 1, '顺企条目要在');
    eq(s.done, 2, 'shunqi 前缀匹配的该有 2 条（含 key 尾缀 shunqi-v4 的形状），头条那条不许进来');
  });

  await check('⑪ fromWorkspace 读不到文件要报 error，不能当成「目标 0 篇」', () => {
    const s = fromWorkspace(path.join(ROOT, '临时文件', '不存在的-夹具目录'), D);
    assert(s.error, '读不到目标表却返回了空结果＝静默把 330 报成 0');
    assert(/读不到|不存在/.test(String(s.error)), 'error 文案要说清原因：' + s.error);
    assert(s.done === undefined, '带 error 时不该给出 done');
  });

  console.log('test-shunqi-progress：' + passed + ' 通过 / ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})();
