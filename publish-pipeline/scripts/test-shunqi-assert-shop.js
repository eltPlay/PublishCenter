#!/usr/bin/env node
/**
 * test-shunqi-assert-shop.js —— 顺企网「防发错店」硬门的回归（1111 新增）
 *
 * 为什么要有：`platforms/shunqi.v4.js` 的 assertShop 是所有账号位发布前的第一道门，
 * 1111 之前全仓没有任何测试碰过它（`grep assertShop scripts/test-*.js` 命中 0），
 * 而它一次判据改动就能让整班发不出去、或反过来把稿子发到别家店里去。
 * 1111 那次取证改造（goto 失败不再静默、失败带上落地 URL/文本片段/登录字样）就是无网作业。
 *
 * 这份测试不碰浏览器、不改 auth-state：用假 page 喂文本，基线从真实
 * `auth-state/shunqi-quota.json` **只读**取（取不到就 SKIP，不伪造）。
 *
 * 用法：runtime\node\node.exe publish-pipeline\scripts\test-shunqi-assert-shop.js
 * 退码：0＝全过；1＝有失败。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const { assertShop, expectedShopId, shopVerifiedAt } = require(path.join(ROOT, 'publish-pipeline', 'platforms', 'shunqi.v4.js')).__test;
const QUOTA = path.join(ROOT, 'publish-pipeline', 'auth-state', 'shunqi-quota.json');

let passed = 0, failed = 0, skipped = 0;
function check(name, fn) {
  return (async () => {
    try {
      await fn();
      console.log('  ok   ' + name);
      passed++;
    } catch (e) {
      if (e && e.SKIP) { console.log('  skip ' + name + ' — ' + e.message); skipped++; return; }
      console.log('  FAIL ' + name + ' — ' + (e && e.message));
      failed++;
    }
  })();
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function skip(msg) { const e = new Error(msg); e.SKIP = true; throw e; }

// 假 page：goto 可注入失败，evaluate 可注入断开，text 决定读到的会员中心文本
function fakePage({ gotoFails = false, evalFails = false, text = '' } = {}) {
  return {
    goto: async () => { if (gotoFails) throw new Error('page.goto: Timeout 45000ms exceeded'); },
    evaluate: async () => {
      if (evalFails) throw new Error('Target page, context or browser has been closed');
      return { url: 'https://cp.11467.com/home/personal/index', head: text.slice(0, 3000), full: text, len: text.length };
    },
  };
}
async function run(page, ent) {
  const logs = [];
  if (shopVerifiedAt) shopVerifiedAt.clear();   // 1113：与 1103 缓存共存——场景间必须清缓存，防上一条「核对通过」短路本条
  const err = await assertShop(page, { enterprise: ent }, (m) => logs.push(String(m))).then(() => null, (e) => String(e.message));
  return { logs, err };
}

(async () => {
  let base = {};
  try { base = (JSON.parse(fs.readFileSync(QUOTA, 'utf8')).accounts) || {}; }
  catch (e) { console.log('SKIP 读不到基线文件 ' + QUOTA); process.exit(0); }
  const ent = Object.keys(base).find((k) => base[k] && base[k].shopId);
  if (!ent) skip('基线文件里没有任何带 shopId 的账号，先跑 shunqi-quota.js --all');
  const shopId = String(base[ent].shopId);
  console.log('基线取自真实文件：' + ent + ' → 店铺 ID ' + shopId + '（只读，不改）');

  const okText = '会员中心 首页 产品 新闻\n东莞市示例企业A有限公司【ID:' + shopId + '】，会员组:【皇冠会员】';

  await check('① 基线齐＋文本正常 ⇒ 核对通过', async () => {
    const { logs, err } = await run(fakePage({ text: okText }), ent);
    assert(!err, '不该抛错，实际抛了：' + err);
    assert(logs.some((l) => l.includes('账号身份核对通过') && l.includes(shopId)), '日志缺核对通过行：' + logs.join(' | '));
  });

  await check('② goto 超时但文本读得到 ⇒ 仍放行，并把 goto 失败写进日志（1111 新增留痕）', async () => {
    const { logs, err } = await run(fakePage({ gotoFails: true, text: okText }), ent);
    assert(!err, '不该抛错，实际抛了：' + err);
    assert(logs.some((l) => l.includes('会员中心 goto 失败')), '缺 goto 失败警告：' + logs.join(' | '));
  });

  await check('③ 前 3000 字没有 ID、全文才有 ⇒ 按全文取值并点名（横幅变长的假阴性）', async () => {
    const long = '【好消息】顺企网 AI 代发工具现已免费开放。'.repeat(200) + '\n东莞市示例企业A有限公司【ID:' + shopId + '】';
    assert(long.slice(0, 3000).indexOf('【ID:') < 0, '夹具没构造出「前 3000 字无 ID」，测试无效');
    const { logs, err } = await run(fakePage({ text: long }), ent);
    assert(!err, '不该抛错，实际抛了：' + err);
    assert(logs.some((l) => l.includes('前 3000 字里没有')), '缺截断提示：' + logs.join(' | '));
  });

  await check('④ 全文无 ID＋有登录字样 ⇒ 抛错要说清是登录态失效', async () => {
    const { err } = await run(fakePage({ text: '顺企网 扫码登录 手机号登录 验证码 登录已失效' }), ent);
    assert(err, '应当抛错却没抛');
    assert(err.includes('登录字样'), '抛错文案缺「登录字样」定性：' + err);
    assert(err.includes('cp.11467.com'), '抛错文案缺落地 URL：' + err);
    assert(err.includes('期望 ' + shopId), '抛错文案缺期望基线：' + err);
  });

  await check('⑤ 全文无 ID＋无登录字样 ⇒ 抛错要指向「停在别的页面/改版」', async () => {
    const { err } = await run(fakePage({ text: '产品发布 表单 标题 正文 图片' }), ent);
    assert(err, '应当抛错却没抛');
    assert(err.includes('未见登录字样'), '抛错文案缺定性：' + err);
    assert(err.includes('前 160 字'), '抛错文案缺现场文本：' + err);
  });

  await check('⑥ 读到别家店铺 ID ⇒ 账号身份不符，拒发（这条硬线不许松）', async () => {
    const other = shopId === '1' ? '2' : String(Number(shopId) - 1);
    const { err } = await run(fakePage({ text: '东莞市示例企业A有限公司【ID:' + other + '】' }), ent);
    assert(err, '应当抛错却没抛');
    assert(err.includes('账号身份不符'), '抛错文案不是「账号身份不符」：' + err);
    assert(err.includes('期望 ' + shopId), '缺期望值：' + err);
  });

  await check('⑦ 页面已断开（evaluate 抛错）⇒ 报「无法读取会员中心文本」并带 goto 结果', async () => {
    const { err } = await run(fakePage({ gotoFails: true, evalFails: true }), ent);
    assert(err, '应当抛错却没抛');
    assert(err.includes('无法读取会员中心文本'), '文案不对：' + err);
    assert(err.includes('goto='), '缺 goto 现场：' + err);
  });

  await check('⑧ 账号位没有基线 ⇒ 报「先跑 shunqi-quota.js」，不许静默放行', async () => {
    const noBase = Object.keys(base).find((k) => base[k] && !base[k].shopId && !base[k].skipped);
    if (!noBase) skip('基线文件里没有「有记录但无 shopId」的账号位（示例企业A2 暂停时才有），本条跳过');
    const { err } = await run(fakePage({ text: okText }), noBase);
    assert(err, '应当抛错却没抛');
    assert(err.includes('没有店铺 ID 基线'), '文案不对：' + err);
    assert(err.includes('shunqi-quota.js'), '缺可执行的修复指引：' + err);
  });

  console.log('test-shunqi-assert-shop：' + passed + ' 通过 / ' + failed + ' 失败 / ' + skipped + ' 跳过');
  process.exit(failed ? 1 : 0);
})();
