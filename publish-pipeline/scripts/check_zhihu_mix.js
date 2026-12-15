#!/usr/bin/env node
'use strict';
// check_zhihu_mix.js —— 知乎日配比的机器门。1209 用户定「全企业每日 2 篇专栏、不发回答」，
// 覆盖 1126 的「1 专栏 + 1 回答」（该口径就地作废；示例企业E 1203 的 2 专栏例外同时并入通用口径）。
//
// 为什么还要单独一个门：专栏走 index.js / platforms/zhihu.v4.js（落 progress.json，url=zhuanlan.zhihu.com/p/…），
// 回答另落 out/zhihu-answer-feed.jsonl（url=…/question/<qid>/answer/<aid>）。两条通道、两个台账——
// 回答通道已停用但旧台账还在，当日混进一条回答就要被发现；专栏少发一篇同理（纯文本规则在批量里会被漏掉，元规则）。
//
// 用法：
//   node check_zhihu_mix.js <企业> [YYYY-MM-DD] [--json]
//   node check_zhihu_mix.js --selftest          # 纯函数正反例，不碰文件
// 退出码：0＝配比合规（当日专栏 2 篇、回答 0 条）；1＝不合规（打印改法）；2＝数据读不到（fail-closed）。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const PROGRESS = path.join(ROOT, 'publish-pipeline', 'progress.json');
const ANSWER_FEED = path.join(ROOT, 'publish-pipeline', 'out', 'zhihu-answer-feed.jsonl');

function localDay() { return new Date().toLocaleDateString('sv-SE'); }
function isColumn(url) { return /zhuanlan\.zhihu\.com\/p\/\d+/.test(String(url || '')); }
function isAnswer(url) { return /zhihu\.com\/question\/\d+\/answer\/\d+/.test(String(url || '')); }
function dayOfTs(ts) { return new Date(Number(ts)).toLocaleDateString('sv-SE'); }

// 纯函数：从 progress + feed 抽某企业某日的专栏/回答条数。
// progress key 形如「企业:<id>:zhihu」；只数 done 且 url 是专栏形态的。
function countFor(progress, feedLines, ent, date) {
  let columns = [], answers = [];
  for (const [key, rec] of Object.entries(progress || {})) {
    if (!key.endsWith(':zhihu') || !key.startsWith(ent + ':')) continue;
    if (!rec || rec.status !== 'done' || !isColumn(rec.url)) continue;
    const d = rec.ts ? dayOfTs(rec.ts) : '';
    if (d === date) columns.push(rec.url);
  }
  for (const line of String(feedLines || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch (e) { continue; }
    if (r.ent !== ent || r.platform !== 'zhihu' || r.kind !== 'answer') continue;
    if ((r.date || dayOfTs(r.ts)) !== date || !isAnswer(r.url)) continue;
    answers.push(r.url);
  }
  return { columns, answers };
}

// 判定（1209 用户定）：当日专栏必须恰 2 篇、回答必须 0 条；少了多了都报。
function verdict(counts, ent, date) {
  const bad = [];
  if (counts.columns.length !== 2) bad.push(ent + ' ' + date + ' 知乎专栏 ' + counts.columns.length + ' 篇（应 2 篇）');
  if (counts.answers.length !== 0) bad.push(ent + ' ' + date + ' 知乎回答 ' + counts.answers.length + ' 条（1209 起回答通道停用，应 0 条）');
  return bad;
}

function selftest() {
  let fail = 0, n = 0;
  const ok = (name, got, want) => { n++; if (JSON.stringify(got) === JSON.stringify(want)) return; fail++; console.log('  ✗ ' + name + ' 期望 ' + JSON.stringify(want) + ' 实得 ' + JSON.stringify(got)); };
  const TS = Date.parse('2026-11-27T10:00:00Z');
  const col = '示例企业A:x-1:zhihu', col2 = '示例企业A:x-3:zhihu', other = '示例企业B:x-2:zhihu';
  const TWO = {
    [col]: { status: 'done', url: 'https://zhuanlan.zhihu.com/p/123', ts: TS },
    [col2]: { status: 'done', url: 'https://zhuanlan.zhihu.com/p/124', ts: TS },
    [other]: { status: 'done', url: 'https://zhuanlan.zhihu.com/p/456', ts: TS }
  };
  const ONE = { [col]: TWO[col], [other]: TWO[other] };
  const feed = JSON.stringify({ ent: '示例企业A', platform: 'zhihu', kind: 'answer', date: '2026-11-27', url: 'https://www.zhihu.com/question/633933836/answer/999', ts: TS }) + '\n'
    + JSON.stringify({ ent: '示例企业B', platform: 'zhihu', kind: 'answer', date: '2026-11-27', url: 'https://www.zhihu.com/question/111/answer/222', ts: TS }) + '\n';
  ok('2 专栏 0 回答 绿', verdict(countFor(TWO, '', '示例企业A', '2026-11-27'), '示例企业A', '2026-11-27'), []);
  ok('只 1 篇专栏 红', verdict(countFor(ONE, '', '示例企业A', '2026-11-27'), '示例企业A', '2026-11-27').length, 1);
  ok('2 专栏 + 1 回答 红', verdict(countFor(TWO, feed, '示例企业A', '2026-11-27'), '示例企业A', '2026-11-27').length, 1);
  ok('3 篇专栏 红', verdict(countFor({ ...TWO, '示例企业A:x-4:zhihu': { status: 'done', url: 'https://zhuanlan.zhihu.com/p/125', ts: TS } }, '', '示例企业A', '2026-11-27'), '示例企业A', '2026-11-27').length, 1);
  ok('跨企业不串号', countFor(TWO, feed, '示例企业A', '2026-11-27').columns.length, 2);
  ok('专栏形态识别', isColumn('https://zhuanlan.zhihu.com/p/123'), true);
  ok('回答形态识别', isAnswer('https://www.zhihu.com/question/1/answer/2'), true);
  ok('非当日不算', countFor(TWO, feed, '示例企业A', '2026-11-26').columns.length, 0);
  console.log(fail ? 'FAIL ' + fail + '/' + n : 'PASS ' + n + '/' + n);
  process.exit(fail ? 1 : 0);
}

function main() {
  const a = process.argv.slice(2);
  if (a.includes('--selftest')) return selftest();
  const ent = a[0];
  const date = (a[1] && !a[1].startsWith('--')) ? a[1] : localDay();
  const asJson = a.includes('--json');
  if (!ent) { console.error('用法：node check_zhihu_mix.js <企业> [YYYY-MM-DD] [--json] | --selftest'); process.exit(2); }
  let progress;
  try { progress = JSON.parse(fs.readFileSync(PROGRESS, 'utf8')); }
  catch (e) { console.error('progress.json 读不到（fail-closed）：' + e.message); process.exit(2); }
  let feed = '';
  try { feed = fs.readFileSync(ANSWER_FEED, 'utf8'); }
  catch (e) { /* feed 不存在＝当日无回答，按 0 条判红，不当数据错误 */ }
  const counts = countFor(progress, feed, ent, date);
  const bad = verdict(counts, ent, date);
  if (asJson) { console.log(JSON.stringify({ ent, date, columns: counts.columns, answers: counts.answers, bad }, null, 1)); }
  else {
    console.log(ent + ' ' + date + ' 知乎配比：专栏 ' + counts.columns.length + ' / 回答 ' + counts.answers.length + '（应 2/0，1209 起全发专栏）');
    if (bad.length) { bad.forEach(b => console.log('  ❌ ' + b)); console.log('  改法：两篇都走 index.js 专栏批次（platforms/zhihu.v4.js）；回答通道 1209 起停用，别再跑 zhihu-answer.js'); }
    else console.log('  ✅ 配比合规');
  }
  process.exit(bad.length ? 1 : 0);
}

if (require.main === module) main();
module.exports = { countFor, verdict, isColumn, isAnswer };
