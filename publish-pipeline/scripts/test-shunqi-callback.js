#!/usr/bin/env node
// test-shunqi-callback.js —— 顺企网提交回调判读（cbVerdict）回归。
// 1130 立：真事故「成功回执被判拒稿」——回执「产品添加成功请等待审核推送百度」含裸「请」，
// 被拒稿正则命中 ⇒ 当天示例企业E 10 条产品稿全记 blocked，后台实际全部审核中。
// 断言面：成功回执一律 success（不许 reject）、额度先于成功判、真拒因仍 reject、空回执 none。
const path = require('path');
const { __test } = require(path.join(__dirname, '..', 'platforms', 'shunqi.v4.js'));
const cbVerdict = __test.cbVerdict;

let fail = 0, n = 0;
const ok = (name, got, want) => {
  n++;
  if (got === want) return;
  fail++;
  console.log('  ✗ ' + name + ' 期望 ' + want + ' 实得 ' + got);
};

// ① 事故原文：成功回执，绝不能被判拒稿
ok('事故原文', cbVerdict('产品添加成功请等待审核推送百度'), 'success');
ok('新闻成功回执', cbVerdict('新闻发布成功，请等待管理员审核'), 'success');
ok('发布成功', cbVerdict('发布成功'), 'success');

// ② 额度优先：即使同时出现「成功」也按额度判（可重投，不当终态）
ok('额度优先', cbVerdict('发布成功了吗？今日额度已用完'), 'quota');
ok('积分不足', cbVerdict('积分不足，请充值'), 'quota');

// ③ 真拒因仍是 reject（回执里没有「成功」两字）
ok('必填缺失', cbVerdict('请填写产品名称'), 'reject');
ok('内容违规', cbVerdict('内容涉嫌违规，禁止发布'), 'reject');
ok('重复提交', cbVerdict('不能重复提交'), 'reject');
ok('提交失败', cbVerdict('提交失败'), 'reject');

// ④ 没拿到回执就交给列表核验，不猜
ok('空回执', cbVerdict(''), 'none');
ok('undefined', cbVerdict(undefined), 'none');
ok('正常跳转文案', cbVerdict('正在跳转…'), 'none');

const real = require(path.join(__dirname, '..', 'platforms', 'shunqi.v4.js'));
ok('走真实模块导出', typeof real.publish, 'function');

// ⑤ 接线自证（1130 事故第二处）：toast 早退那条也必须走 cbVerdict，
//    否则 1323 行的回调判据再正确，成功回执也会在 1311 行被裸正则（含「请」）先判成 blocked。
const fs = require('fs');
const src = fs.readFileSync(path.join(__dirname, '..', 'platforms', 'shunqi.v4.js'), 'utf8');
ok('toast 早退走 cbVerdict', /const earlyVerdict = cbVerdict\(earlyReason\)/.test(src), true);
ok('toast 早退按 reject 判', /earlyVerdict === 'reject'/.test(src), true);
ok('裸正则已移除', /earlyReason && \/不足\|失败\|错误\|禁止\|违规\|不能\|请\|必须\|拒绝\|敏感\|限流\//.test(src), false);


console.log(fail ? 'FAIL ' + fail + '/' + n : 'test-shunqi-callback：' + n + '/' + n + ' 通过');
process.exit(fail ? 1 : 0);
