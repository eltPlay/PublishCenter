#!/usr/bin/env node
'use strict';
/*
 * test-monthly-summary.js —— monthly_summary.js 的回归测试（1210，纯临时夹具，不碰生产账本）。
 *
 * 守的是这些判据（每条都是「不修就会印出谎数」的形状）：
 *   ① `planned=null`（当天计划没留痕）**不能当 0**：否则「完成 317 / 计划 34」会被印成 932% 达成率。
 *      1210 首跑就是这么翻车的，所以这条既断数据也断呈现（带 † 的段不许出百分比）。
 *   ② 待补按**逐日**累加，不按月相减：这天欠 3、那天多发 3，月度相减会抹平成 0。
 *   ③ 未到日不进分母、也不报缺口；采不到的日子进 dataGaps（别当成「没干活」）。
 *   ④ 链接数只数表格里链接列的裸 URL，`(草稿)`/`—`/后台管理页占位不计；跨文档重复只数一次；
 *      媒体映射表的「媒体」列是第三方站点名 ⇒ 归 geo-media，不许长出一屏一次性站点名。
 *   ⑤ 客户名解析：名册里的短名（示例企业A→示例企业A）能筛；歧义与查无都要报错（退 2），不静默筛出 0 家。
 *   ⑥ 落盘：MD/JSON 都写、带客户过滤时文件名带客户名；JSON 里数字与文本表一致（防「MD 好看、JSON 空」）。
 *   ⑦ 恒绿证伪：计划>0 却一条链接都数不到时，必须进 dataGaps（否则「链接 0」看着像正常）。
 * 用法：runtime\node\node.exe publish-pipeline\scripts\test-monthly-summary.js
 * 退出码：0=全过 / 1=有 FAIL
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ms = require('./monthly_summary');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}
const W = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, 'utf8'); return p; };

/** 造一天的底账返回（形状＝lib/delivery-ledger.collect() 的产物，只放本脚本会读的字段）。 */
function cust(ent, status, o) {
  const s = o || {};
  return {
    enterprise: ent, socialRunBy: s.runBy || 'company', machine: s.machine || null, status,
    blocking: status === 'blocked' ? 1 : 0, partials: status === 'partial' ? 1 : 0, warnings: 0,
    summary: {
      social: Object.assign({ planned: 0, done: 0, failed: 0, missing: 0, draft: 0, byPlatform: {} }, s.social),
      geo: Object.assign({ planned: 0, backfilled: 0 }, s.geo),
      website: Object.assign({ planned: 0, published: 0 }, s.website),
      media: Object.assign({ planned: 0, accepted: 0, uncertain: 0, rejected: 0 }, s.media),
      docs: Object.assign({ result: [], links: [], linksInline: null, mediaMap: [] }, s.docs),
      client: { heartbeats: [], batches: [] }
    },
    anomalies: s.anomalies || []
  };
}
const day = (date, customers, sourceErrors) => ({
  date, schema: 1, sourceErrors: sourceErrors || [],
  totals: {
    customers: customers.length,
    complete: customers.filter((c) => c.status === 'complete').length,
    partial: customers.filter((c) => c.status === 'partial').length,
    blocked: customers.filter((c) => c.status === 'blocked').length,
    skipped: customers.filter((c) => c.status === 'skipped').length
  },
  customers
});

/* ------------------------------ 夹具仓库（只放文档，不碰真账本） ------------------------------ */

function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'monthly-'));
  W(path.join(root, '产物库/文档/甲企业/2026-12/甲企业-每日发布结果-20261201.md'),
    `# 甲企业 每日发布结果 2026-12-01\n\n| # | 平台 | 标题 | 状态 | 链接 | 备注 |\n|---|---|---|---|---|---|\n| 1 | shunqi | A | done | https://a.example/1.htm |  |\n| 2 | weixin | B | done | — | 草稿未群发 |\n| 3 | baijiahao | C | done | https://a.example/3.htm |  |\n\n补一条正文里的链接 https://a.example/prose.htm 供参考。\n`);
  W(path.join(root, '产物库/文档/甲企业/2026-12/甲企业-媒体发布映射-20261201.md'),
    `| 篇序 | 标题 | 媒体 | 单价 | 状态 | taskId | 出稿链接 |\n|---|---|---|---|---|---|---|\n| 第01篇 | D | 33健康网 | ￥6 | 已发布 | 1001 | https://media.example/x1.html |\n| 第02篇 | E | 妆造网 | ￥8 | 待处理 | 1002 |  |\n`);
  W(path.join(root, '产物库/文档/_运营/映射台账/2026-12/每日链接汇总-20261201.md'),
    `# 每日链接汇总 · 2026-12-01\n\n## 甲企业（2 篇）\n\n| # | 平台 | 标题 | 状态 | 链接 | 备注 |\n|---|---|---|---|---|---|\n| 1 | shunqi | A | done | https://a.example/1.htm | 重复的那条 |\n| 2 | toutiao | F | done | https://a.example/6.htm |  |\n\n## 乙企业（1 篇）\n\n| # | 平台 | 标题 | 状态 | 链接 | 备注 |\n|---|---|---|---|---|---|\n| 1 | sohu | G | done | https://b.example/7.htm | 别家的，不许算到甲头上 |\n`);
  W(path.join(root, '产物库/文档/_运营/发布结果/2026-12/GEO出稿链接-20261201.md'),
    `# 2家客户 GEO 出稿链接（2026-12-01）\n\n## 甲企业\n\n已出稿 2/2。\n\n\`\`\`\n某新闻网 https://out.example/n1.html\n某日报 http://out.example/n2.html\n\`\`\`\n`);
  return root;
}

function docsFor(ent) {
  return {
    result: [`产物库/文档/${ent}/2026-12/${ent}-每日发布结果-20261201.md`],
    links: [], linksInline: `产物库/文档/${ent}/2026-12/${ent}-每日发布结果-20261201.md`,
    mediaMap: [`产物库/文档/${ent}/2026-12/${ent}-媒体发布映射-20261201.md`]
  };
}

/* ------------------------------ 用例 ------------------------------ */

function main() {
  check('① planned=null 不当 0：计入「计划未留痕」，不进待补、不出百分比', () => {
    const rep = ms.aggregate({
      month: '2026-12', today: '2026-12-01', maxDays: 1, digests: false,
      loadRunLogs: { byDate: new Map(), rows: 0 },
      collectDay: (d) => day(d, [cust('甲企业', 'complete', { social: { planned: null, done: 7 } })])
    });
    const c = rep.customers[0];
    assert.strictEqual(c.tracks.social.planned, 0, '计划没留痕时不进计划数');
    assert.strictEqual(c.tracks.social.done, 7);
    assert.strictEqual(c.tracks.social.unknownDays, 1);
    assert.strictEqual(c.pending, 0, '不知道计划就不算缺口——但要把 unknownDays 印出来');
    assert.ok(ms.trackCell(c, 'social').includes('†1'), ms.trackCell(c, 'social'));
    assert.ok(!ms.trackCell(c, 'social').includes('%'), '带 † 的段不许出百分比：' + ms.trackCell(c, 'social'));
    assert.strictEqual(rep.totals.plannedUnknownDays, 1);
  });

  check('①b 全月都留了痕的段照常出百分比；计划 0 不出现除零', () => {
    const rep = ms.aggregate({
      month: '2026-12', today: '2026-12-02', maxDays: 2, digests: false,
      loadRunLogs: { byDate: new Map(), rows: 0 },
      collectDay: (d) => day(d, [cust('甲企业', 'complete', { social: { planned: 5, done: d.endsWith('01') ? 3 : 5 } })])
    });
    const c = rep.customers[0];
    assert.strictEqual(ms.trackCell(c, 'social'), '8/10（80%）', ms.trackCell(c, 'social'));
    const zero = ms.aggregate({
      month: '2026-12', today: '2026-12-01', maxDays: 1, digests: false, loadRunLogs: { byDate: new Map(), rows: 0 },
      collectDay: (d) => day(d, [cust('甲企业', 'complete', {})])
    });
    assert.ok(ms.trackCell(zero.customers[0], 'social').includes('0/0'), ms.trackCell(zero.customers[0], 'social'));
  });

  check('② 待补逐日累加：这天欠 3、那天多发 3 ⇒ 待补 3，不是 0', () => {
    const rep = ms.aggregate({
      month: '2026-12', today: '2026-12-02', maxDays: 2, digests: false,
      loadRunLogs: { byDate: new Map(), rows: 0 },
      collectDay: (d) => day(d, [cust('甲企业', 'partial', { social: { planned: 5, done: d.endsWith('01') ? 2 : 8 } })])
    });
    const c = rep.customers[0];
    assert.strictEqual(c.planned, 10);
    assert.strictEqual(c.done, 10);
    assert.strictEqual(c.pending, 3, '按月相减会抹平成 0，实得 ' + c.pending);
  });

  check('②b 发布失败计入待补（不是只算计划差）', () => {
    const rep = ms.aggregate({
      month: '2026-12', today: '2026-12-01', maxDays: 1, digests: false, loadRunLogs: { byDate: new Map(), rows: 0 },
      collectDay: (d) => day(d, [cust('甲企业', 'partial', { social: { planned: 4, done: 4, failed: 2 } })])
    });
    assert.strictEqual(rep.customers[0].pending, 2);
  });

  check('③ 未到日不进分母也不报缺口；采不到的日子进 dataGaps', () => {
    const rep = ms.aggregate({
      month: '2026-12', today: '2026-12-03', digests: false, loadRunLogs: { byDate: new Map(), rows: 0 },
      collectDay: (d) => { if (d === '2026-12-02') throw new Error('底账坏了'); return day(d, [cust('甲企业', 'complete', { social: { planned: 1, done: 1 } })]); }
    });
    assert.strictEqual(rep.daysInMonth, 31);
    assert.strictEqual(rep.totals.futureDays, 28, '12-04 起都算未到，实得 ' + rep.totals.futureDays);
    assert.strictEqual(rep.collected, 2, '12-01/12-03 采到，12-02 抛错不算');
    assert.strictEqual(rep.totals.workedDays, 2);
    assert.ok(rep.dataGaps.some((g) => /2026-12-02 底账采不到/.test(g)), JSON.stringify(rep.dataGaps));
    assert.ok(!rep.dataGaps.some((g) => /2026-12-2/.test(g)), '未到日不许进缺口');
  });

  const root = fixtureRoot();
  W(path.join(root, 'publish-pipeline/auth-manager/enterprises.json'), JSON.stringify({ list: ['甲企业', '乙企业', '甲乙丙商贸'] }));
  const logByDate = new Map([
    ['2026-12-01', [{ file: 'daily-run-log.json', customer: 'all', status: 'complete', note: '全绿' }, { file: 'daily-run-log.json', customer: '甲企业', status: 'complete', note: '' }]],
    ['2026-12-02', [{ file: 'daily-run-log.json', customer: '甲企业', status: 'partial', note: '媒体 2 单待出稿' }]]
  ]);
  let linksRep = null;
  check('④ 链接数：表格链接列 + 正文 + 跨客户台账归位；草稿占位不计；同链去重', () => {
    linksRep = ms.aggregate({
      month: '2026-12', today: '2026-12-02', maxDays: 2, root,
      loadRunLogs: { byDate: logByDate, rows: 3 },
      collectDay: (d) => day(d, [
        cust('甲企业', d.endsWith('01') ? 'complete' : 'partial', { social: { planned: 3, done: 3, byPlatform: { shunqi: { planned: 1, done: 1 }, weixin: { planned: 1, done: 1, draft: 1 } } }, docs: docsFor('甲企业') }),
        cust('乙企业', 'complete', { social: { planned: 1, done: 1, byPlatform: { sohu: { planned: 1, done: 1 } } } })
      ])
    });
    const a = linksRep.customers.find((c) => c.enterprise === '甲企业');
    const b = linksRep.customers.find((c) => c.enterprise === '乙企业');
    // 甲：结果表 2 条（微信「—」不计）+ 正文 1 条 + 媒体映射 1 条 + 汇总台账 1 条新（重复那条去重）+ GEO 出稿 2 条 = 7
    assert.strictEqual(a.links, 7, JSON.stringify(a.linkByPlatform));
    assert.strictEqual(a.linkByPlatform.shunqi, 1, '汇总表里重复的 shunqi 链接只数一次');
    assert.strictEqual(a.linkByPlatform.toutiao, 1, '跨客户台账按 ## 段归位，甲的归甲');
    assert.strictEqual(a.linkByPlatform['(正文/未标平台)'], 1);
    assert.strictEqual(a.linkByPlatform['geo-media'], 3, '媒体映射 1 条 + GEO出稿 2 条都归 geo-media：' + JSON.stringify(a.linkByPlatform));
    assert.ok(!a.linkByPlatform['33健康网'] && !a.linkByPlatform['妆造网'], '第三方站点名不许自成平台行');
    assert.strictEqual(b.links, 1, '乙只拿到自己那一条：' + JSON.stringify(b.linkByPlatform));
    assert.strictEqual(linksRep.totals.links, 8, "甲 7 + 乙 1");
    const weixin = a.platforms.find((p) => p.platform === 'weixin');
    // 夹具两天返回同一份 byPlatform ⇒ 计划/完成都是 2（月度就是逐日相加，不做去重）
    assert.ok(weixin && weixin.planned === 2 && weixin.done === 2, '平台表收了 byPlatform：' + JSON.stringify(weixin));
    const geo = linksRep.platforms.find((p) => p.platform === 'geo-media');
    assert.strictEqual(geo.links, 3, JSON.stringify(geo));
    const shunqi = linksRep.platforms.find((p) => p.platform === 'shunqi');
    assert.strictEqual(shunqi.planned, 2, '全局平台表也要有计划数（旧 bug：只在这儿记链接）：' + JSON.stringify(shunqi));
  });

  check('④b --digests false 时只数客户自己的交付物文档', () => {
    const r = ms.aggregate({
      month: '2026-12', today: '2026-12-01', maxDays: 1, root, digests: false,
      loadRunLogs: { byDate: new Map(), rows: 0 },
      collectDay: (d) => day(d, [cust('甲企业', 'complete', { docs: docsFor('甲企业') })])
    });
    assert.strictEqual(r.customers[0].links, 4, '结果表 2 + 正文 1 + 媒体映射 1，实得 ' + r.customers[0].links);
  });

  check('⑤ 客户名解析：短名进名册能筛；歧义/查无都报错（不静默筛 0 家）', () => {
    const real = path.resolve(__dirname, '..', '..');
    assert.strictEqual(ms.resolveClient(real, '示例企业A'), '示例企业A');
    assert.strictEqual(ms.resolveClient(real, '示例企业F'), '示例企业F');
    assert.strictEqual(ms.resolveClient(real, '示例企业A2'), '示例企业A', '账号位先归主企业');
    assert.throws(() => ms.resolveClient(real, '不存在的客户'), /名册里没有/);
    // 歧义用夹具名册测（真名册现在没有能撞前缀的两家，写死「毅」这类查询会随名册漂移而误红）
    const amb = fs.mkdtempSync(path.join(os.tmpdir(), 'monthly-amb-'));
    W(path.join(amb, 'publish-pipeline/auth-manager/enterprises.json'), JSON.stringify({ list: ['甲乙丙商贸', '甲乙丁实业'] }));
    assert.throws(() => ms.resolveClient(amb, '甲乙'), /匹配到多家/, '两家都含「甲乙」时必须让人写清楚');
    assert.throws(() => ms.resolveClient(root, '甲'), /匹配到多家/, '「甲」同时命中甲企业与甲乙丙商贸 ⇒ 也要报错');
    assert.strictEqual(ms.resolveClient(root, '甲企'), '甲企业');
    const rep = ms.aggregate({
      month: '2026-12', today: '2026-12-01', maxDays: 1, client: '甲企', root,
      loadRunLogs: { byDate: new Map(), rows: 0 },
      collectDay: () => day('2026-12-01', [cust('甲企业', 'complete', { social: { planned: 1, done: 1 } }), cust('乙企业', 'complete', {})])
    });
    assert.deepStrictEqual(rep.customers.map((c) => c.enterprise), ['甲企业']);
    assert.strictEqual(rep.client, '甲企业');
  });

  check('⑤b 日台账：全局行与客户行都读，客户行状态进客户行', () => {
    const a = linksRep.customers.find((c) => c.enterprise === '甲企业');
    assert.strictEqual(a.runLog.rows, 2, JSON.stringify(a.runLog));
    assert.strictEqual(a.runLog.complete, 1);
    assert.strictEqual(a.runLog.partial, 1);
  });

  check('⑥ 落盘：MD + JSON 都写、客户过滤进文件名、JSON 与文本表数字一致', () => {
    const dir = path.join(root, 'out');
    const files = ms.writeOutputs(root, linksRep, { out: dir, noMd: false });
    assert.ok(fs.existsSync(files.files.json) && fs.existsSync(files.files.md), JSON.stringify(files.files));
    const j = JSON.parse(fs.readFileSync(files.files.json, 'utf8'));
    assert.strictEqual(j.month, '2026-12');
    assert.strictEqual(j.totals.links, linksRep.totals.links);
    const md = fs.readFileSync(files.files.md, 'utf8');
    assert.ok(md.includes('# 月度交付汇总 · 2026-12'), md.slice(0, 60));
    assert.ok(md.includes('| 客户 | 承接 |'), 'MD 要有客户表');
    assert.ok(md.includes(String(linksRep.totals.links)), 'MD 要印出链接合计');
    const filtered = ms.writeOutputs(root, { ...linksRep, client: '甲企业' }, { out: dir, noMd: false });
    assert.ok(path.basename(filtered.files.md).includes('甲企业'), filtered.files.md);
    const only = ms.writeOutputs(root, linksRep, { out: path.join(root, 'out2'), noMd: true });
    assert.ok(!only.files.md, '--no-md 时不写 Markdown');
  });

  check('⑦ 恒绿证伪：有计划却一条链接都数不到 ⇒ 必须进 dataGaps', () => {
    const r = ms.aggregate({
      month: '2026-12', today: '2026-12-01', maxDays: 1, root, digests: false,
      loadRunLogs: { byDate: new Map(), rows: 0 },
      collectDay: (d) => day(d, [cust('甲企业', 'complete', { social: { planned: 5, done: 5 }, docs: { result: [], links: [], linksInline: null, mediaMap: [] } })])
    });
    assert.strictEqual(r.customers[0].links, 0);
    assert.ok(r.dataGaps.some((g) => /数不到一条对外链接/.test(g)), JSON.stringify(r.dataGaps));
  });

  check('⑦b 缺文档不炸：交付物指向的文件不存在时只少计数，不抛异常', () => {
    const r = ms.aggregate({
      month: '2026-12', today: '2026-12-01', maxDays: 1, root, digests: false,
      loadRunLogs: { byDate: new Map(), rows: 0 },
      collectDay: (d) => day(d, [cust('甲企业', 'complete', { docs: { result: ['产物库/文档/甲企业/2026-12/不存在.md'], links: [], linksInline: null, mediaMap: [] } })])
    });
    assert.strictEqual(r.customers[0].links, 0);
    assert.strictEqual(r.collected, 1);
  });

  check('⑧ 参数与退码：坏 month/未知参数/未知客户都判 2；一天采不到判 3', () => {
    assert.strictEqual(ms.main(['--month', '2026-13-x']), 2);
    assert.strictEqual(ms.main(['--bogus']), 2);
    assert.strictEqual(ms.main(['--month', '2026-12', '--client', '查无此人', '--no-md']), 2);
    assert.strictEqual(ms.main(['--help']), 0);
    // 「一天都没采到」用**整月都在未来**触发（空 --root 仍会从仓库绝对路径读到数，判不出这条分支）
    assert.strictEqual(ms.main(['--month', '2027-01', '--no-md', '--check']), 3, '整月未到 ⇒ 一天都没采到 ⇒ 3');
  });

  check('⑧b monthDays 处理二月与 30 天月', () => {
    assert.strictEqual(ms.monthDays('2026-02').length, 28);
    assert.strictEqual(ms.monthDays('2024-02').length, 29);
    assert.strictEqual(ms.monthDays('2026-04').length, 30);
    assert.strictEqual(ms.monthDays('2026-12')[0], '2026-12-01');
  });

  console.log(`\nmonthly_summary 夹具测试：${pass} 过 / ${fail} 红`);
  return fail ? 1 : 0;
}

process.exit(main());
