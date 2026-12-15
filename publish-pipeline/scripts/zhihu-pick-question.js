#!/usr/bin/env node
'use strict';
// zhihu-pick-question.js —— 知乎回答的「问题池」登记与轮转挑题（1126 立；⚠ 1209 用户定全企业改 2 篇专栏、回答通道停用，
// 本脚本仅留作历史回看与应急回滚，日班不再调用。与 zhihu-answer.js 配套，别单独拿来发稿）。
//
// 为什么不自动搜知乎：问题 id 必须来自真实存在的问题页，自动搜在登录态/反爬下不稳（1120 实测匿名访问
// 被安全验证挡住），且回答必须「真答该问题」——挑题是半人工环节。本脚本把已由人确认的问题 URL 登记成池，
// 之后每天 --pick 自动挑一个**未答过**的（按登记顺序），输出给 zhihu-answer.js --question。
//
// 用法：
//   node zhihu-pick-question.js --add <企业> <问题url|id> [标题]   # 登记候选（幂等：同 question 不重复加）
//   node zhihu-pick-question.js --pick <企业> [--json]              # 挑一个未答过的问题（不修改池）
//   node zhihu-pick-question.js --list [企业]                       # 列出池与已答状态
//   node zhihu-pick-question.js --selftest                          # 纯函数自测
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
// 1126 核对修正：池子放 references（入 git）而不是 out/（整目录被 .gitignore 第 94 行忽略）——
// 候选问题是人工整理的知识资产，放 out/ 会换机即丢；回答台账 feed 才是运行数据，留 out/。
const POOL = path.join(ROOT, 'publish-pipeline', 'references', 'zhihu-question-pool.json');
const FEED = path.join(ROOT, 'publish-pipeline', 'out', 'zhihu-answer-feed.jsonl');

function questionId(v) {
  const s = String(v || '');
  const m = s.match(/question\/(\d+)/) || s.match(/^(\d+)$/);
  return m ? m[1] : '';
}
function loadPool() {
  try { return JSON.parse(fs.readFileSync(POOL, 'utf8')); }
  catch (e) { return { schema: 1, pools: {} }; }
}
function answeredIds(ent) {
  const out = new Set();
  try {
    for (const line of fs.readFileSync(FEED, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let r; try { r = JSON.parse(line); } catch (e) { continue; }
      if (r.ent === ent && r.platform === 'zhihu' && r.kind === 'answer' && r.question) out.add(String(r.question));
    }
  } catch (e) { /* feed 不存在＝无已答 */ }
  return out;
}
function pick(pool, ent, answered) {
  const list = (pool.pools && pool.pools[ent]) || [];
  const used = answered || new Set();
  return list.find(q => !used.has(String(q.question))) || null;   // 按登记顺序，未答优先
}
function add(pool, ent, url, title) {
  const qid = questionId(url);
  if (!qid) return { ok: false, error: '问题 id 解析失败：' + url };
  if (!pool.pools) pool.pools = {};
  const list = pool.pools[ent] || (pool.pools[ent] = []);
  if (list.some(q => String(q.question) === qid)) return { ok: true, added: false, question: qid, note: '已登记，跳过' };
  list.push({ question: qid, url: 'https://www.zhihu.com/question/' + qid, title: title || '', addedAt: new Date().toISOString().slice(0, 10) });
  return { ok: true, added: true, question: qid };
}
function save(pool) {
  fs.mkdirSync(path.dirname(POOL), { recursive: true });
  fs.writeFileSync(POOL, JSON.stringify(pool, null, 1) + '\n', 'utf8');
}
function selftest() {
  let fail = 0, n = 0;
  const ok = (name, got, want) => { n++; if (JSON.stringify(got) === JSON.stringify(want)) return; fail++; console.log('  ✗ ' + name + ' 期望 ' + JSON.stringify(want) + ' 实得 ' + JSON.stringify(got)); };
  ok('id 解析', questionId('https://www.zhihu.com/question/633933836/answer/1'), '633933836');
  ok('id 非法', questionId('abc'), '');
  const p = { schema: 1, pools: { X: [{ question: '111', url: 'u1' }, { question: '222', url: 'u2' }] } };
  ok('首挑未答', pick(p, 'X', new Set()).question, '111');
  ok('跳过已答', pick(p, 'X', new Set(['111'])).question, '222');
  ok('全答完返回 null', pick(p, 'X', new Set(['111', '222'])), null);
  ok('add 幂等', add(p, 'X', '222', 't').added, false);
  ok('add 新题', add(p, 'X', '333', 't').added, true);
  console.log(fail ? 'FAIL ' + fail + '/' + n : 'PASS ' + n + '/' + n);
  process.exit(fail ? 1 : 0);
}
function main() {
  const a = process.argv.slice(2);
  if (a.includes('--selftest')) return selftest();
  const opt = (name) => { const i = a.indexOf(name); return i >= 0 && a[i + 1] && !a[i + 1].startsWith('--') ? a[i + 1] : ''; };
  const ent = opt('--pick') || opt('--list') || '';
  if (a.includes('--add')) {
    const e = opt('--add'), url = a[a.indexOf('--add') + 2], title = a[a.indexOf('--add') + 3] || '';
    if (!e || !url) { console.error('用法：--add <企业> <问题url|id> [标题]'); process.exit(2); }
    const pool = loadPool(), r = add(pool, e, url, title);
    if (!r.ok) { console.error(r.error); process.exit(2); }
    if (r.added) save(pool);
    console.log(JSON.stringify(r));
    return;
  }
  if (a.includes('--pick')) {
    if (!ent) { console.error('用法：--pick <企业> [--json]'); process.exit(2); }
    const q = pick(loadPool(), ent, answeredIds(ent));
    if (!q) { console.error('问题池空或该企业的候选都已答过——先用 --add 登记新的人肉确认问题'); process.exit(1); }
    if (a.includes('--json')) console.log(JSON.stringify(q));
    else console.log(q.question + ' | ' + q.url + (q.title ? ' | ' + q.title : ''));
    return;
  }
  if (a.includes('--list')) {
    const pool = loadPool();
    const who = ent || Object.keys(pool.pools || {});
    for (const e of (Array.isArray(who) ? who : [who])) {
      const used = answeredIds(e);
      console.log('=== ' + e + ' ===');
      ((pool.pools && pool.pools[e]) || []).forEach(q => console.log((used.has(String(q.question)) ? '[已答] ' : '[待答] ') + q.question + ' | ' + (q.title || q.url)));
    }
    return;
  }
  console.error('用法：--add <企业> <问题url|id> [标题] | --pick <企业> [--json] | --list [企业] | --selftest');
  process.exit(2);
}
if (require.main === module) main();
module.exports = { questionId, pick, add, loadPool, answeredIds };
