'use strict';
// test-delivery-ledger.js —— 交付底账的自测（1023 第二轮）。
// 每条都造夹具把判据逼出来：既要能绿，也要能红（缺篇目/失败/回填没完/订单不确定…）。
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-delivery-ledger.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ledger = require('../lib/delivery-ledger');

let passed = 0, total = 0, skipped = 0;
function check(name, fn, skipReason) {
  total++;
  if (skipReason) {
    skipped++;
    console.log('  SKIP ' + name + ' :: ' + skipReason);
    return;
  }
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { console.log('  FAIL ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}

check('gitShow 缓存保留失败诊断，过期后允许恢复', () => {
  const vm = require('vm');
  const source = fs.readFileSync(path.join(__dirname, '../lib/delivery-ledger.js'), 'utf8').replace(/\r\n/g, '\n');
  const from = source.indexOf('function gitShow(');
  const to = source.indexOf('\n}\n', from) + 2;
  assert(from >= 0 && to > from, 'gitShow extraction anchors missing');
  let now = 1000, fail = true, calls = 0;
  const context = vm.createContext({
    path, fs, gitCache: new Map(), GIT_TTL_MS: 30000, Date: { now: () => now }, gitExe: () => 'fixture-git',
    execFileSync: () => { calls++; if (fail) throw new Error('fixture unreadable'); return '{"ok":true}'; },
  });
  vm.runInContext(source.slice(from, to), context);
  const first = [], second = [];
  assert.strictEqual(context.gitShow('', 'fixture.git', 'progress.json', first), null);
  assert.strictEqual(context.gitShow('', 'fixture.git', 'progress.json', second), null);
  assert.strictEqual(first.length, 1);
  assert.deepStrictEqual(second, first);
  assert.strictEqual(calls, 1);
  now += 30001; fail = false;
  const recovered = [];
  assert.strictEqual(context.gitShow('', 'fixture.git', 'progress.json', recovered).ok, true);
  assert.deepStrictEqual(recovered, []);
  assert.strictEqual(calls, 2);
});

const D = '2026-10-23';
const B = ledger.dayBounds(D);
const T = B.start + 3600e3;
const YESTERDAY = B.start - 1000;
const NOW = B.end + 3600e3;
const DAY_AGO_3 = 3 * 86400000;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-ledger-'));
function doc(name, body) {
  const dir = path.join(TMP, '产物库', '文档');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, 'utf8');
  return { name, path: file, category: ledger.docCategory(name), size: 1 };
}

function src(over) {
  return Object.assign({
    localBatches: [], progress: {}, feedEvents: [], weekEvents: [], geoManifests: [], orders: [],
    dailyLog: [], docs: [], website: { geo: null, official: null }, mediaTotals: {},
    onboarding: { rows: [], errors: [] }, client: [], sourceErrors: []
  }, over || {});
}
function one(sources, over) {
  const o = over || {};
  const r = ledger.build({ root: TMP, date: D, bounds: B, now: o.now || NOW, sources, entFilter: o.entFilter || null });
  return o.raw ? r : r.customers[0];
}
function codes(c) { return c.anomalies.map((a) => a.code); }
function has(c, code, severity) {
  const hit = c.anomalies.find((a) => a.code === code);
  assert(hit, `缺异常 ${code}，实到 ${JSON.stringify(codes(c))}`);
  if (severity) assert.strictEqual(hit.severity, severity, `${code} 严重度应为 ${severity}，实为 ${hit.severity}`);
  return hit;
}
function absent(c, code) { assert(!c.anomalies.some((a) => a.code === code), `不该出现 ${code}：${JSON.stringify(codes(c))}`); }

const onb = (over) => ({ rows: [Object.assign({ enterprise: '甲企业', socialRunBy: 'company' }, over || {})], errors: [] });
const batch = (items) => [{ file: 'jia-261023-rest.json', items }];
const item = (id, platform) => ({ id, title: 'T' + id, enterprise: '甲企业', platforms: [platform] });
const prog = (id, platform, v) => ({ [`甲企业:${id}:${platform}`]: Object.assign({ status: 'done', url: 'https://example.com/' + id, mode: 'publish', ts: T }, v) });
const geoOk = [{ file: 'g.json', enterprise: '甲企业', phase: 'backfilled', target: 2, articleIds: 2, backfill: 2, frozen: true }];
const ordersOk = [{ enterprise: '甲企业', phase: 'accepted', taskId: 11, media: 'M1' }, { enterprise: '甲企业', phase: 'accepted', taskId: 12, media: 'M2' }];
const docsOk = () => [doc('甲企业-每日发布结果-20261023.md', '## 链接汇总表\nhttps://example.com/a\n'), doc('甲企业-媒体发布映射-20261023.md', '| 媒体 | https://example.com/b |')];

const baseSources = () => src({
  localBatches: batch([item('a1', 'sohu'), item('a2', 'csdn')]),
  progress: { ...prog('a1', 'sohu'), ...prog('a2', 'csdn') },
  geoManifests: geoOk, orders: ordersOk, mediaTotals: { 甲企业: 2 }, docs: docsOk(), onboarding: onb()
});

check('文件名日期取最左 token（补发批次不记错日子）', () => {
  assert.strictEqual(ledger.inferDateFromName('example_a-261023-rest.json'), '2026-10-23');
  assert.strictEqual(ledger.inferDateFromName('website_content_20261023.json'), '2026-10-23');
  assert.strictEqual(ledger.inferDateFromName('example_a-261022-rest-补发-20261021-7525.json'), '2026-10-22');
  assert.strictEqual(ledger.inferDateFromName('cmd-20261023-113332-sqkill3.json'), '2026-10-23');
  assert.strictEqual(ledger.inferDateFromName('toutiao-rewrite-261022.json'), '2026-10-22');
  assert.strictEqual(ledger.inferDateFromName('MANIFEST.txt'), null);
  assert.strictEqual(ledger.inferDateFromName('x-991345-y.json'), null);
});

check('日期边界与非法日期', () => {
  const b = ledger.dayBounds('2026-10-23');
  assert.strictEqual(b.end - b.start, 86400000);
  assert.strictEqual(b.compact, '20261023');
  assert.throws(() => ledger.dayBounds('2026-02-30'), /不是真实日期/);
  assert.throws(() => ledger.dayBounds('20261023'), /YYYY-MM-DD/);
});

check('URL 净化：公众号后台 token 一律剥掉', () => {
  assert.strictEqual(ledger.sanitizeUrl('https://mp.weixin.qq.com/cgi-bin/appmsg?appmsgid=1&token=REDACTED'), null);
  assert.strictEqual(ledger.sanitizeUrl('https://www.sohu.com/a/1_2?x=1'), 'https://www.sohu.com/a/1_2');
  assert.strictEqual(ledger.sanitizeUrl(undefined), null);
});

check('progress 键解析（企业名/条目/平台）', () => {
  assert.deepStrictEqual(ledger.parseProgressKey('甲企业:a1:sohu'), { ent: '甲企业', itemId: 'a1', platform: 'sohu' });
  assert.strictEqual(ledger.parseProgressKey('nokey'), null);
});

check('全绿当天＝complete 且无 block/partial', () => {
  const c = one(baseSources());
  assert.strictEqual(c.status, 'complete', JSON.stringify(codes(c)));
  assert.deepStrictEqual([c.summary.social.planned, c.summary.social.done], [2, 2]);
  assert.deepStrictEqual([c.summary.geo.backfilled, c.summary.media.accepted], [2, 2]);
  assert.strictEqual(c.blocking + c.partials, 0);
});

check('计划里有、当日没跑 ⇒ partial NOT_EXECUTED', () => {
  const s = baseSources();
  s.localBatches = batch([item('a1', 'sohu'), item('a2', 'csdn'), item('a3', 'csdn')]);
  const c = one(s);
  assert.strictEqual(c.status, 'partial');
  has(c, 'NOT_EXECUTED', 'partial');
  assert.strictEqual(c.summary.social.missing, 1);
});

check('终态失败 ⇒ block PUBLISH_FAILED', () => {
  const s = baseSources();
  s.progress['甲企业:a2:csdn'] = { status: 'blocked', err: '未登录', ts: T };
  const c = one(s);
  assert.strictEqual(c.status, 'blocked');
  has(c, 'PUBLISH_FAILED', 'block');
});

check('计划已满时多出的失败＝计划外，不判阻塞', () => {
  const s = baseSources();
  s.localBatches = batch([item('a1', 'sohu'), item('a2', 'csdn')]);
  s.progress = {
    '甲企业:a1:sohu': { status: 'done', url: 'https://example.com/a1', mode: 'publish', ts: T },
    '甲企业:a2:csdn': { status: 'done', url: 'https://example.com/a2', mode: 'publish', ts: T },
    '甲企业:a3:zhihu': { status: 'blocked', err: '该问题不可回答', ts: T }
  };
  const c = one(s);
  assert.strictEqual(c.status, 'complete', JSON.stringify(codes(c)));
  assert.strictEqual(c.summary.social.failed, 0, `计划内失败应为 0，实到 ${c.summary.social.failed}`);
  assert.strictEqual(c.summary.social.extraFailed, 1, `计划外失败应为 1，实到 ${c.summary.social.extraFailed}`);
  absent(c, 'PUBLISH_FAILED');
  has(c, 'PUBLISH_EXTRA_FAILED', 'info');
});

check('失败后补发成功 ⇒ 只算历史，不判阻塞', () => {
  const s = baseSources();
  s.feedEvents = [
    { phase: 'item-end', ent: '甲企业', itemId: 'a2', platform: 'csdn', status: 'failed', ts: T + 1000 },
    { phase: 'item-end', ent: '甲企业', itemId: 'a2', platform: 'csdn', status: 'done', url: 'https://blog.csdn.net/x', ts: T + 2000 }
  ];
  const c = one(s);
  assert.strictEqual(c.status, 'complete', JSON.stringify(codes(c)));
  absent(c, 'PUBLISH_FAILED');
});

check('草稿箱＝按完成计，仅留痕；无单篇链平台（快手）豁免', () => {
  const s = baseSources();
  s.localBatches = batch([item('a1', 'weixin'), item('a2', 'kuaishou')]);
  s.progress = {
    '甲企业:a1:weixin': { status: 'done', url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?token=REDACTED', mode: 'draft', ts: T },
    '甲企业:a2:kuaishou': { status: 'done', url: null, mode: 'publish', ts: T }
  };
  const c = one(s);
  assert.strictEqual(c.status, 'complete', JSON.stringify(codes(c)));
  has(c, 'DRAFT_PENDING', 'info');
  absent(c, 'NO_PUBLIC_LINK');
});

check('非草稿却没对外链接 ⇒ partial NO_PUBLIC_LINK', () => {
  const s = baseSources();
  s.progress['甲企业:a2:csdn'] = { status: 'done', url: null, mode: 'publish', ts: T };
  const c = one(s);
  assert.strictEqual(c.status, 'partial');
  has(c, 'NO_PUBLIC_LINK', 'partial');
});

check('GEO 没回填完 ⇒ block（订单再多也不算交付）', () => {
  const s = baseSources();
  s.geoManifests = [{ file: 'g.json', enterprise: '甲企业', phase: 'ready', target: 2, articleIds: 2, backfill: 0, frozen: false }];
  const c = one(s);
  assert.strictEqual(c.status, 'blocked');
  has(c, 'GEO_NOT_BACKFILLED', 'block');
});

check('媒体订单不确定/被拒 ⇒ block；少于配额 ⇒ partial', () => {
  const s = baseSources();
  s.orders = [{ enterprise: '甲企业', phase: 'uncertain', media: 'M1' }, { enterprise: '甲企业', phase: 'accepted', taskId: 2, media: 'M2' }];
  const c1 = one(s);
  assert.strictEqual(c1.status, 'blocked');
  has(c1, 'MEDIA_UNCERTAIN', 'block');
  s.orders = [{ enterprise: '甲企业', phase: 'rejected', media: 'M1' }, { enterprise: '甲企业', phase: 'accepted', taskId: 2, media: 'M2' }];
  has(one(s), 'MEDIA_REJECTED', 'block');
  s.orders = [{ enterprise: '甲企业', phase: 'accepted', taskId: 2, media: 'M2' }];
  const c3 = one(s);
  assert.strictEqual(c3.status, 'partial');
  has(c3, 'MEDIA_SHORT', 'partial');
});

check('官网报告少一篇 ⇒ block WEBSITE_SHORT', () => {
  const s = baseSources();
  s.website = { geo: { enterprise: '甲企业', total: 10, published: 9, saved: 10, report: path.join(TMP, 'wr.json') }, official: null };
  const c = one(s);
  assert.strictEqual(c.status, 'blocked');
  has(c, 'WEBSITE_SHORT', 'block');
  assert.strictEqual(c.summary.website.planned, 10);
});

check('客户机告警：计划数并进社交、缺口算一次（不重复计 done）', () => {
  const s = src({
    onboarding: onb({ socialRunBy: 'client', machine: 'm1', platforms: ['shunqi'], taskbook: 'cron/x.md' }),
    client: [{
      machine: 'm1', repo: null, hasEvidence: true,
      heartbeats: { system: { ts: new Date(NOW).toISOString(), lane: 'system', wsVer: 'v1', pendingDelivery: 0, uncertain: 0 }, user: null },
      receipts: [], progress: { '甲企业:b1:baijiahao': { status: 'done', url: 'https://example.com/b1', mode: 'publish', ts: T } },
      alerts: [
        { time: '04:48:24', tag: 'CREATE-DONE', batch: 'ld-1023-sq', ent: '甲企业', done: null, total: null, partial: false, needsAuth: false, platform: null, note: '', createPlan: { sq: 30, sh: 8 } },
        { time: '07:51:16', tag: 'COMPLETE', batch: 'ld-1023-sq', ent: '甲企业', done: 0, total: 30, partial: false, needsAuth: true, platform: 'shunqi', note: '零凭证Cookie' },
        { time: '07:51:16', tag: 'COMPLETE', batch: 'ld-1023-sh', ent: '甲企业', done: 6, total: 8, partial: true, needsAuth: false, platform: null, note: '缺搜狐2篇' }
      ]
    }],
    docs: docsOk(), geoManifests: [], mediaTotals: {}, orders: []
  });
  const c = one(s);
  assert.strictEqual(c.status, 'blocked', JSON.stringify(codes(c)));
  assert.strictEqual(c.summary.social.planned, 38);
  assert.strictEqual(c.summary.social.done, 1);
  assert.strictEqual(c.summary.social.missing, 32);
  has(c, 'CLIENT_BATCH_SHORT', 'block');
});

check('客户机补发后的 COMPLETE-EXTRA 覆盖旧 PARTIAL；NEEDS-AUTH 可被后续草稿解除', () => {
  const mk = (alerts, progress) => src({
    onboarding: onb({ socialRunBy: 'client', machine: 'm2', platforms: ['weixin'] }),
    client: [{
      machine: 'm2', repo: null, hasEvidence: true,
      heartbeats: { system: { ts: new Date(NOW).toISOString(), lane: 'system', wsVer: 'v1', pendingDelivery: 0, uncertain: 0 }, user: null },
      receipts: [], progress, alerts
    }],
    docs: docsOk(), geoManifests: [], mediaTotals: {}, orders: []
  });
  const create = { time: '04:48:24', at: B.start + 4.8 * 3600e3, tag: 'CREATE-DONE', batch: 'ld-1023-sq', ent: '甲企业', done: null, total: null, partial: false, needsAuth: false, platform: null, note: '', createPlan: { sh: 8 } };
  const auth = { time: '06:04:02', at: B.start + 6.07 * 3600e3, tag: 'NEEDS-AUTH', batch: null, ent: null, done: null, total: null, partial: false, needsAuth: true, platform: 'weixin', note: '零凭证Cookie' };
  const short = { time: '07:51:16', at: B.start + 7.85 * 3600e3, tag: 'COMPLETE', batch: 'ld-1023-sh', ent: '甲企业', done: 6, total: 8, partial: true, needsAuth: false, platform: null, note: '缺服务号2篇' };
  const extra = { time: '09:47:00', at: B.start + 9.78 * 3600e3, tag: 'COMPLETE-EXTRA', batch: 'ld-1023-sh', ent: '甲企业', done: 8, total: 8, partial: false, needsAuth: false, platform: null, note: '扫码重授权后补进草稿箱' };
  const drafts = {
    '甲企业:c1:weixin': { status: 'done', url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?token=REDACTED', mode: 'draft', ts: B.start + 9.6 * 3600e3 },
    '甲企业:c2:weixin': { status: 'done', url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?token=REDACTED', mode: 'draft', ts: B.start + 9.6 * 3600e3 }
  };

  // 只有 6/8 那行 ⇒ 仍判批次缺口（这条防「改宽了，缺口看不见」）
  const c1 = one(mk([create, auth, short], drafts));
  assert.strictEqual(c1.status, 'blocked', JSON.stringify(codes(c1)));
  has(c1, 'CLIENT_BATCH_SHORT', 'block');
  absent(c1, 'CLIENT_NEEDS_AUTH');

  // 补发后追加 COMPLETE-EXTRA ⇒ 批次 8/8、告警解除，只剩「草稿待群发」提醒
  const c2 = one(mk([create, auth, short, extra], drafts));
  assert.strictEqual(c2.status, 'complete', JSON.stringify(codes(c2)));
  assert.strictEqual(c2.summary.client.batches[0].done, 8);
  absent(c2, 'CLIENT_BATCH_SHORT');
  absent(c2, 'CLIENT_NEEDS_AUTH');
  has(c2, 'DRAFT_PENDING', 'info');

  // 只有告警、没有后续 done ⇒ 仍需人工登录（解除必须有证据，不能凭批次数推）
  const c3 = one(mk([create, auth, short, extra], {}));
  has(c3, 'CLIENT_NEEDS_AUTH', 'block');
});

check('回执人工结案：已结案的非 0 回执不再报警，未结案的照样报', () => {
  const mkRow = (receipts) => ({
    machine: 'm3', repo: null, hasEvidence: true,
    heartbeats: { system: { ts: new Date(NOW).toISOString(), lane: 'system', wsVer: 'v1', pendingDelivery: 0, uncertain: 0 }, user: null },
    receipts, progress: {}, alerts: []
  });
  const bad = (id, extra) => Object.assign({ id, lane: 'system', exit: 1, timedOut: false, acked: false, ackReason: null }, extra || {});
  const mk = (receipts) => src({
    onboarding: onb({ socialRunBy: 'client', machine: 'm3', platforms: ['sohu'] }),
    client: [mkRow(receipts)], docs: docsOk()
  });
  const c1 = one(mk([bad('cmd-a')]));
  has(c1, 'CLIENT_RECEIPT_FAILED', 'warn');
  assert.deepStrictEqual(c1.summary.client.receipts.failed, ['m3/cmd-a']);

  const c2 = one(mk([bad('cmd-a', { acked: true, ackReason: '只读诊断' }), bad('cmd-b')]));
  has(c2, 'CLIENT_RECEIPT_FAILED', 'warn');
  assert.deepStrictEqual(c2.summary.client.receipts.failed, ['m3/cmd-b']);
  assert.strictEqual(c2.summary.client.receipts.acked, 1);

  const c3 = one(mk([bad('cmd-a', { acked: true, ackReason: '只读诊断' })]));
  absent(c3, 'CLIENT_RECEIPT_FAILED');
  assert.strictEqual(c3.summary.client.receipts.acked, 1);
});

check('接入清单写客户机却零证据 ⇒ partial CLIENT_EVIDENCE_MISSING', () => {
  const s = src({
    onboarding: onb({ socialRunBy: 'client', machine: 'm9', platforms: ['sohu'], taskbook: 'cron/x.md' }),
    client: [{ machine: 'm9', repo: null, hasEvidence: false, heartbeats: { system: null, user: null }, receipts: [], progress: {}, alerts: [] }],
    docs: docsOk()
  });
  const c = one(s);
  assert.strictEqual(c.status, 'partial');
  has(c, 'CLIENT_EVIDENCE_MISSING', 'partial');
});

check('没有任何当日产物文档 ⇒ partial NO_DELIVERY_DOC', () => {
  const s = baseSources();
  s.docs = [];
  const c = one(s);
  assert.strictEqual(c.status, 'partial');
  has(c, 'NO_DELIVERY_DOC', 'partial');
});

check('链接汇总按渠道名命名（示例企业A顺企网-…）也算该客户的交付物', () => {
  const ENT = '示例企业A';
  const s = src({
    localBatches: [{ file: 'example_a-261023-示例企业A-sq.json', items: [{ id: 'n1', title: 'T', enterprise: ENT, platforms: ['shunqi'] }] }],
    progress: { [`${ENT}:n1:shunqi`]: { status: 'done', url: 'https://example.com/n1', mode: 'publish', ts: T } },
    docs: [doc('示例企业A顺企网-链接汇总-20261023.md', '| 1 | https://example.com/n1 |')],
    onboarding: onb({ enterprise: ENT })
  });
  const c = one(s);
  absent(c, 'NO_DELIVERY_DOC');
});

check('别家渠道名的链接表不会算到当前客户头上', () => {
  const s = baseSources();
  s.docs = [doc('乙企业-链接汇总-20261023.md', '| 1 | https://example.com/x |')];
  const c = one(s);
  has(c, 'NO_DELIVERY_DOC', 'partial');
});

check('结果文档里没有链接（有对外发布）⇒ partial NO_LINK_TABLE', () => {
  const s = baseSources();
  s.docs = [doc('甲企业-每日发布结果-20261023.md', '## 一、发布\n全部成功，链接见后台。')];
  const c = one(s);
  assert.strictEqual(c.status, 'partial');
  has(c, 'NO_LINK_TABLE', 'partial');
});

check('只做 GEO 的客户不要求链接汇总表', () => {
  const s = src({
    geoManifests: [{ file: 'g.json', enterprise: '甲企业', phase: 'backfilled', target: 2, articleIds: 2, backfill: 2, frozen: true }],
    orders: ordersOk, mediaTotals: { 甲企业: 2 },
    docs: [doc('甲企业-每日发布结果-20261023.md', '回填 2/2，媒体 2 单已受理。'), doc('甲企业-媒体发布映射-20261023.md', '媒体清单')],
    onboarding: onb()
  });
  const c = one(s);
  assert.strictEqual(c.status, 'complete', JSON.stringify(codes(c)));
  absent(c, 'NO_LINK_TABLE');
});

check('日台账：all 行只进全局 sourceError 不落每家；企业行 partial⇒partial；complete 却有阻塞⇒LOG_OPTIMISTIC（1112 行为变更）', () => {
  const s = baseSources();
  s.dailyLog = [{ customer: 'all', status: 'partial', note: '头条 2 篇未公开', at: '' }];
  const g = one(s, { raw: true });
  const c1 = g.customers[0];
  assert.strictEqual(c1.status, 'complete', JSON.stringify(codes(c1)));
  absent(c1, 'DAILY_LOG_PARTIAL');
  assert.ok((g.sourceErrors || []).some((x) => String(x).includes('日台账全局是 partial')), JSON.stringify(g.sourceErrors));
  const s2 = baseSources();
  s2.dailyLog = [{ customer: '甲企业', status: 'partial', note: '漏 1 篇', at: '' }];
  const c2 = one(s2);
  assert.strictEqual(c2.status, 'partial');
  has(c2, 'DAILY_LOG_PARTIAL', 'partial');
  const s3 = baseSources();
  s3.progress['甲企业:a2:csdn'] = { status: 'failed', ts: T };
  s3.dailyLog = [{ customer: '甲企业', status: 'complete', note: '全绿', at: '' }];
  const c3 = one(s3);
  assert.strictEqual(c3.status, 'blocked');
  has(c3, 'LOG_OPTIMISTIC', 'warn');
});

check('近 7 天未了结的旧失败 ⇒ 只提醒，不改当天状态', () => {
  const s = baseSources();
  s.weekEvents = [{ phase: 'item-end', ent: '甲企业', itemId: 'old', platform: 'sohu', status: 'blocked', ts: B.start - DAY_AGO_3 }];
  const c = one(s);
  assert.strictEqual(c.status, 'complete', JSON.stringify(codes(c)));
  has(c, 'CARRYOVER_FAILURE', 'warn');
});

check('昨天的 ts 不算今天（跨天边界）', () => {
  const s = baseSources();
  s.progress = { ...prog('a1', 'sohu', { ts: YESTERDAY }), ...prog('a2', 'csdn') };
  const c = one(s);
  assert.strictEqual(c.summary.social.done, 1);
  has(c, 'NOT_EXECUTED', 'partial');
});

check('批次外补发（unplanned done）计入执行', () => {
  const s = baseSources();
  s.progress['甲企业:extra:sohu'] = { status: 'done', url: 'https://example.com/e', mode: 'publish', ts: T };
  const c = one(s);
  assert.strictEqual(c.summary.social.done, 3);
  assert.deepStrictEqual(c.items.unplanned, ['extra:sohu']);
});

check('--ent 过滤只留一家', () => {
  const s = baseSources();
  s.localBatches = batch([item('a1', 'sohu'), item('a2', 'csdn'), item('z1', 'sohu')]);
  s.localBatches[0].items[2] = { id: 'z1', title: 'Z', enterprise: '乙企业', platforms: ['sohu'] };
  const r = ledger.build({ root: TMP, date: D, bounds: B, now: NOW, sources: s, entFilter: '甲企业' });
  assert.deepStrictEqual(r.customers.map((c) => c.enterprise), ['甲企业']);
});

check('阻塞优先于缺口，汇总计数对得上', () => {
  const s = baseSources();
  s.progress['甲企业:a2:csdn'] = { status: 'blocked', ts: T };
  s.localBatches = batch([item('a1', 'sohu'), item('a2', 'csdn'), item('a3', 'csdn')]);
  const r = ledger.build({ root: TMP, date: D, bounds: B, now: NOW, sources: s });
  assert.strictEqual(r.totals.blocked, 1);
  assert.strictEqual(r.totals.complete, 0);
  assert.strictEqual(r.customers[0].status, 'blocked');
});

check('渲染：文本与 Markdown 都带三家且不外泄 token', () => {
  const s = baseSources();
  s.progress['甲企业:a1:sohu'] = { status: 'done', url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?token=REDACTED', mode: 'draft', ts: T };
  const r = ledger.build({ root: TMP, date: D, bounds: B, now: NOW, sources: s });
  const text = ledger.renderText(r);
  const md = ledger.renderMarkdown(r);
  assert(text.includes('甲企业') && md.includes('甲企业'));
  assert(md.includes('交付索引 ' + D));
  assert(!text.includes('SECRET') && !md.includes('SECRET'), '渲染结果外泄了 URL 查询串里的凭据');
});

check('parseClientAlerts 只收当天、认得三种行', () => {
  const text = [
    '2026-10-22 08:26:21 COMPLETE batch=ld-1022-sq ent=示例企业D done=30/30 note=昨天的',
    '2026-10-23 04:48:24 CREATE-DONE batch=ld-1023-sq ent=示例企业D sq=30 sh=8 created_md=38',
    '2026-10-23 07:37:17 NEEDS-AUTH 示例企业D shunqi ret=noCredential note=零登录凭证Cookie',
    '2026-10-23 07:51:16 COMPLETE batch=ld-1023-sh ent=示例企业D done=6/8 PARTIAL note=缺搜狐号2篇'
  ].join('\n');
  const rows = ledger.parseClientAlerts(text, '2026-10-23');
  assert.strictEqual(rows.length, 3);
  assert.deepStrictEqual(rows.map((r) => r.tag), ['CREATE-DONE', 'NEEDS-AUTH', 'COMPLETE']);
  assert.strictEqual(rows[0].createPlan.sq, 30);
  assert.strictEqual(rows[0].createPlan.sh, 8);
  assert.strictEqual(rows[0].createPlan.created, undefined);
  assert.strictEqual(rows[1].needsAuth, true);
  assert.strictEqual(rows[1].platform, 'shunqi');
  assert.strictEqual(rows[2].partial, true);
  assert.strictEqual(rows[2].done, 6);
});

check('loadSources 走真实文件层：批次/文档/GEO/订单/官网/客户机都能读到，裸仓读不到只记数据源问题', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-root-'));
  const ops = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-ops-'));
  const mk = (p, body) => { const f = path.join(root, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body, 'utf8'); };
  const mkOps = (p, body) => { const f = path.join(ops, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body, 'utf8'); };
  mk('publish-pipeline/input/fixture-261023-a.json', JSON.stringify([
    { id: 'f1', title: 'F1', enterprise: '夹具客户', platforms: ['sohu'] },
    { id: 'f2', title: 'F2', enterprise: '夹具客户', platforms: ['csdn'] }
  ]));
  mk('publish-pipeline/input/fixture-261022-a.json', JSON.stringify([{ id: 'old', enterprise: '夹具客户', platforms: ['sohu'] }]));
  mk('publish-pipeline/input/website_content_20261023.json', JSON.stringify([{ title: '不算社交批次' }]));
  mk('publish-pipeline/input/website_config_fixture_20261023.json', JSON.stringify({ enterprise: '夹具客户' }));
  mk('publish-pipeline/progress.json', JSON.stringify({
    '夹具客户:f1:sohu': { status: 'done', url: 'https://example.com/f1', mode: 'publish', ts: T },
    '夹具客户:f2:csdn': { status: 'done', url: 'https://example.com/f2', mode: 'publish', ts: T },
    '夹具客户:f9:sohu': { status: 'done', url: 'https://example.com/f9', mode: 'publish', ts: YESTERDAY }
  }));
  mk('publish-pipeline/auth-state/safety/geo/m.json', JSON.stringify({ schema: 1, enterprise: '夹具客户', date: D, phase: 'backfilled', target: 2, articleIds: [1, 2], backfill: { 1: { title: 'x', bodyHash: 'a'.repeat(64) }, 2: { title: 'y', bodyHash: 'b'.repeat(64) } }, frozen: true }));
  mk('publish-pipeline/auth-state/safety/geo/session.json', JSON.stringify({ schema: 1 }));
  mk('publish-pipeline/auth-state/safety/geo/orders/o1.json', JSON.stringify({ enterprise: '夹具客户', date: D, phase: 'accepted', taskId: 77, media: 'M' }));
  mk('publish-pipeline/auth-state/safety/geo/orders/o2.json', JSON.stringify({ enterprise: '夹具客户', date: '2026-10-22', phase: 'accepted', taskId: 78, media: 'M' }));
  mk('publish-pipeline/daily-run-log.json', JSON.stringify({ runs: { 0: { date: D, customer: 'all', status: 'complete', note: 'n', at: '' } } }));
  mk('publish-pipeline/out/geo_20261023/website_report.json', JSON.stringify([{ saved: true, published: true }, { saved: true, published: true }]));
  mk('临时文件/official_publish_20261023-060000.json', JSON.stringify({ total: 2, ok: 2, skipped: 0, fail: 0 }));
  mk('产物库/文档/夹具客户-每日发布结果-20261023.md', '链接 https://example.com/f1');
  mk('产物库/文档/夹具客户-社交链接汇总表-20261023.md', '| https://example.com/f2 |');
  mk('产物库/文档/客户机发布状态-20261023.md', 'board');
  mk('publish-pipeline/customers/fixture.json', JSON.stringify({ schema: 1, enterprise: '夹具客户', socialRunBy: 'client', machine: 'fx', platforms: ['sohu'], taskbook: 'cron/x.md' }));
  mkOps('return/fx/opencode_channel_alerts.log', `2026-10-23 07:51:16 COMPLETE batch=fx-1023-a ent=夹具客户 done=1/2 PARTIAL note=缺一台\r\n`);
  mkOps('return/fx/heartbeat.json', JSON.stringify({ machine: 'fx', lane: 'system', ts: new Date(NOW).toISOString(), wsVer: 'v9', pendingDelivery: 0, uncertain: 0 }));
  mkOps('return/fx/inbox-out/cmd-20261023-x.json', JSON.stringify({ id: 'cmd-20261023-x', exit: 0 }));
  mkOps('return/fx/inbox-out/cmd-20261023-bad.json', JSON.stringify({ id: 'cmd-20261023-bad', exit: 1 }));
  mkOps('return/fx/receipt-ack.json', JSON.stringify({ schema: 1, acks: { 'cmd-20261023-bad': { reason: '只读诊断', at: '2026-10-23T08:00:00+08:00' } } }));
  fs.mkdirSync(path.join(ops, 'fx', 'WorkbuddyWorkSpace-Fx.git'), { recursive: true });

  const sources = ledger.loadSources({ root, bounds: B, now: NOW, opsRoot: ops });
  assert.strictEqual(sources.localBatches.length, 1, '只应收到当天那一个批次：' + JSON.stringify(sources.localBatches.map((b) => b.file)));
  assert.strictEqual(sources.localBatches[0].items.length, 2);
  assert.strictEqual(sources.geoManifests.length, 1);
  assert.strictEqual(sources.geoManifests[0].backfill, 2);
  assert.strictEqual(sources.orders.length, 1);
  assert.strictEqual(sources.website.geo.published, 2);
  assert.strictEqual(sources.website.official.ok, 2);
  assert.strictEqual(sources.docs.length, 3);
  assert.strictEqual(sources.dailyLog.length, 1);
  assert.strictEqual(sources.client.length, 1);
  assert.strictEqual(sources.client[0].alerts[0].done, 1);
  assert.strictEqual(sources.client[0].heartbeats.system.wsVer, 'v9');
  assert.strictEqual(sources.client[0].progress, null);
  assert.strictEqual(sources.client[0].receipts.find((r) => r.id === 'cmd-20261023-bad').acked, true, 'receipt-ack.json 应把 id 标成已结案');
  assert(sources.sourceErrors.some((e) => e.includes('progress.json')), '裸仓读不到必须留话：' + JSON.stringify(sources.sourceErrors));

  const report = ledger.build({ root, date: D, bounds: B, now: NOW, sources });
  const c = report.customers.find((x) => x.enterprise === '夹具客户');
  assert(c, '夹具客户应进底账：' + JSON.stringify(report.customers.map((x) => x.enterprise)));
  assert.strictEqual(c.summary.social.planned, 4, JSON.stringify(c.summary.social));
  assert.strictEqual(c.summary.website.planned, 4);
  assert.strictEqual(c.summary.media.accepted, 1);
  assert.strictEqual(c.status, 'blocked', JSON.stringify(codes(c)));
  has(c, 'CLIENT_BATCH_SHORT', 'block');
  assert.strictEqual(c.socialRunBy, 'client');
  assert.strictEqual(c.machine, 'fx');
  assert.strictEqual(c.summary.social.done, 2);
  assert.strictEqual(c.summary.client.receipts.failed.length, 0, '非 0 回执已结案，不该再报：' + JSON.stringify(c.summary.client.receipts));
  assert.strictEqual(c.summary.client.receipts.acked, 1);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(ops, { recursive: true, force: true });
});

check('1209：同一天两家企业的官网报告各归各家，旧「最新一份」不再挤掉别家', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-official-'));
  const mk = (p, body) => { const f = path.join(root, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body, 'utf8'); };
  mk('产物库/文档/官网内容批次/yy.json', JSON.stringify([{ images: ['D:/x/企业配图/示例企业A/a.jpg'] }]));
  mk('临时文件/official_publish_20261023-052108.json', JSON.stringify({ input: '产物库/文档/官网内容批次/yy.json', total: 10, ok: 10, skipped: 0, fail: 0 }));
  mk('临时文件/official_示例企业F_20261023-095000.json', JSON.stringify({ enterprise: '示例企业F', total: 4, ok: 4, skipped: 0, fail: 0, items: [] }));
  const s = ledger.loadSources({ root, bounds: B, now: NOW, opsRoot: path.join(root, 'ops') });
  assert.strictEqual(s.website.official.ok, 10, '旧「最新一份」仍应是示例企业A那份');
  assert.strictEqual(s.website.officialByEnterprise['示例企业A'].ok, 10);
  assert.strictEqual(s.website.officialByEnterprise['示例企业A'].total, 10);
  assert.strictEqual(s.website.officialByEnterprise['示例企业F'].ok, 4);
  assert.strictEqual(s.website.officialByEnterprise['示例企业F'].total, 4);
  assert.notStrictEqual(s.website.officialByEnterprise['示例企业F'].file, s.website.official.file);
  const r = ledger.build({ root, date: D, bounds: B, now: NOW, sources: s });
  const yy = r.customers.find((x) => x.enterprise === '示例企业A');
  const oy = r.customers.find((x) => x.enterprise === '示例企业F');
  assert.strictEqual(yy.summary.website.planned, 10, '示例企业A官网计划不得被示例企业F报告挤掉');
  assert.strictEqual(yy.summary.website.published, 10);
  assert.strictEqual(oy.summary.website.planned, 4);
  assert.strictEqual(oy.summary.website.published, 4);
  fs.rmSync(root, { recursive: true, force: true });
});

check('产物库分层：loadDocs 递归企业/月份与 _运营；月台账只读当天日期节', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-docscan-'));
  const mk = (p, body) => { const f = path.join(root, '产物库', '文档', p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body, 'utf8'); };
  const table = (status) => '| 篇序 | 标题 | 媒体 | 单价 | 状态 | taskId |\n|---|---|---|---|---|---|\n| 1 | T | M | ￥1 | ' + status + ' | 1 |\n';
  mk('示例企业A/2026-10/示例企业A-每日发布结果-20261023.md', '链接 https://example.com/a');
  mk('示例企业A/2026-10/示例企业A-媒体发布映射-20261023.md', table('已受理'));
  mk('示例企业A/2026-10/示例企业A-GEO媒体台账-202610.md', '## 2026-10-22\n\n' + table('已拒稿') + '\n## 2026-10-23\n\n' + table('待处理'));
  mk('_运营/发布结果/2026-10/客户机发布状态-20261023.md', 'board');
  mk('_运营/发布结果/2026-10/别家-20261022.md', 'old');
  const docs = ledger.loadDocs(root, B);
  const names = docs.map((d) => d.name);
  assert(names.includes('示例企业A-每日发布结果-20261023.md'), JSON.stringify(names));
  assert(names.includes('示例企业A-GEO媒体台账-202610.md'), '月台账应纳入：' + JSON.stringify(names));
  assert(names.includes('客户机发布状态-20261023.md'), '运维文档应纳入：' + JSON.stringify(names));
  assert(!names.includes('别家-20261022.md'), '非当天 _运营 文档不该纳入：' + JSON.stringify(names));
  assert.strictEqual(ledger.docCategory('示例企业A-自媒体发布-20261023.md'), 'result');
  assert.strictEqual(ledger.docCategory('示例企业A-顺企网发布-20261023.md'), 'result');
  const rows = ledger.mediaOrdersFromDocs(docs, D);
  assert.deepStrictEqual(rows.map((r) => r.phase).sort(), ['accepted', 'accepted'], '当天主映射 1 + 月台账 1：' + JSON.stringify(rows));
  assert(rows.some((r) => r.monthlyLedger), '月台账行要带 monthlyLedger 标记：' + JSON.stringify(rows));
  fs.rmSync(root, { recursive: true, force: true });
}, fs.existsSync(path.join(__dirname, '..', 'references', 'products-layout.json')) ? null
  : '公开快照未包含 publish-pipeline/references/products-layout.json，docscan 的企业白名单为空；不虚构企业布局来放宽递归扫描断言。');

check('媒体映射取数：待处理算投放、拒稿单列；月台账无 manifest 不报 GEO_MANIFEST_MISSING', () => {
  const body = '| 篇序 | 标题 | 媒体 | 单价 | 状态 | taskId |\n|---|---|---|---|---|---|\n| 1 | A | M1 | ￥1 | 待处理 | 1 |\n| 2 | B | M2 | ￥1 | 已拒稿 | 2 |\n';
  const d = doc('甲企业-GEO媒体台账-202610.md', '## ' + D + '\n\n' + body);
  const mediaMapOrders = ledger.mediaOrdersFromDocs([d], D);
  const s = src({
    onboarding: onb(), localBatches: batch([item('a1', 'sohu')]), progress: prog('a1', 'sohu'),
    mediaTotals: { 甲企业: 2 }, docs: [d], mediaMapOrders,
    dailyLog: [{ customer: 'all', status: 'complete', note: '全局完成', at: '' }]
  });
  const c = one(s);
  assert.strictEqual(c.summary.media.accepted, 1, JSON.stringify(c.summary.media));
  assert.strictEqual(c.summary.media.rejected, 1, JSON.stringify(c.summary.media));
  has(c, 'MEDIA_REJECTED', 'block');
  absent(c, 'GEO_MANIFEST_MISSING');
  absent(c, 'NO_DAILY_LOG');
  assert.strictEqual(c.status, 'blocked');
});

check('同一篇拒稿后重投成功 ⇒ 历史拒稿不再锁成 MEDIA_REJECTED（1209 示例企业F）', () => {
  const body = '| 篇序 | 标题 | 媒体 | 单价 | 状态 | taskId |\n|---|---|---|---|---|---|\n'
    + '| 1 | #3935 | 新华文讯 | ￥5 | 已拒稿 | 3431 |\n'
    + '| 2 | #3935 | 新华文讯 | ￥5 | 已受理 | 3455 |\n'
    + '| 3 | #3936 | 每日资讯 | ￥5 | 已拒稿 | 3432 |\n';
  const d = doc('甲企业-媒体发布映射-20261023.md', body);
  const rows = ledger.mediaOrdersFromDocs([d], D);
  assert.strictEqual(rows.filter((r) => r.phase === 'accepted').length, 1, JSON.stringify(rows));
  assert.strictEqual(rows.filter((r) => r.phase === 'rejected').length, 1, '没有成功后续的拒稿仍要单列：' + JSON.stringify(rows));
  const s = src({
    onboarding: onb(), localBatches: batch([item('a1', 'sohu')]), progress: prog('a1', 'sohu'),
    mediaTotals: { 甲企业: 2 }, docs: [d], mediaMapOrders: rows,
    dailyLog: [{ customer: 'all', status: 'complete', note: '全局完成', at: '' }]
  });
  const c = one(s);
  assert.strictEqual(c.summary.media.accepted, 1);
  assert.strictEqual(c.summary.media.rejected, 1);
  has(c, 'MEDIA_REJECTED', 'block');

  const body2 = body + '| 4 | #3936 | 每日资讯 | ￥5 | 待处理 | 3456 |\n';
  const d2 = doc('甲企业-媒体发布映射-20261023.md', body2);
  const rows2 = ledger.mediaOrdersFromDocs([d2], D);
  assert.strictEqual(rows2.filter((r) => r.phase === 'rejected').length, 0, JSON.stringify(rows2));
  const s2 = src({
    onboarding: onb(), localBatches: batch([item('a1', 'sohu')]), progress: prog('a1', 'sohu'),
    mediaTotals: { 甲企业: 2 }, docs: [d2], mediaMapOrders: rows2,
    dailyLog: [{ customer: 'all', status: 'complete', note: '全局完成', at: '' }]
  });
  const c2 = one(s2);
  assert.strictEqual(c2.summary.media.accepted, 2);
  assert.strictEqual(c2.summary.media.rejected, 0);
  absent(c2, 'MEDIA_REJECTED');
});

check('有本地计划时，客户机额外 shunqi progress 不并进 social.done（不出现 45/17）', () => {
  const s = src({
    onboarding: onb(), localBatches: batch([item('a1', 'sohu')]), progress: prog('a1', 'sohu'),
    client: [{
      machine: 'm1', repo: null, hasEvidence: true, receipts: [], alerts: [],
      heartbeats: { system: null, user: null },
      progress: { '甲企业:c1:shunqi': { status: 'done', url: 'https://example.com/c1', mode: 'publish', ts: T } }
    }]
  });
  const c = one(s);
  assert.strictEqual(c.summary.social.planned, 1, JSON.stringify(c.summary.social));
  assert.strictEqual(c.summary.social.done, 1, JSON.stringify(c.summary.social));
});

check('客户机规则差异 ⇒ 信息级留痕 RULES_DRIFT，不计入提醒；版本不同不告警（1208 口径）', () => {
  const mk = (rulesState) => src({
    onboarding: onb({ socialRunBy: 'client', machine: 'm1', platforms: ['sohu'], taskbook: 'cron/a.md' }),
    channelTarget: { version: '2026.10.26-r99', file: 'LATEST.txt' },
    client: [{ machine: 'm1', repo: null, hasEvidence: true, receipts: [], progress: {}, alerts: [], rulesState,
      heartbeats: { system: { ts: new Date(NOW).toISOString(), lane: 'system', wsVer: '2026.10.23-r17', pendingDelivery: 0, uncertain: 0, diskFreeGb: 500 }, user: null } }],
    docs: docsOk()
  });
  const rep = one(mk({ at: new Date(NOW).toISOString(), differing: [{ rel: '规范/a.md', expected: 'aa', actual: 'bb' }], missing: [], conflicts: [] }), { raw: true });
  const drift = rep.customers[0];
  const hit = has(drift, 'RULES_DRIFT', 'info');
  assert(hit.message.includes('规范/a.md') && hit.message.includes('正常'), hit.message);
  assert(hit.evidence.files.includes('规范/a.md'), '信息里要能查到文件名：' + JSON.stringify(hit.evidence));
  const warnCount = drift.anomalies.filter((a) => a.severity === 'warn').length;
  assert.strictEqual(drift.warnings, warnCount, '规则差异是信息级，不该计入提醒/待处理：' + JSON.stringify(codes(drift)));
  assert.strictEqual(rep.totals.warnings, warnCount, '汇总提醒数也不该含信息级规则差异');
  absent(drift, 'VERSION_DRIFT');
  assert.strictEqual(drift.status, 'complete', '规则差异是正常状态，不该把当天判成待补：' + JSON.stringify(codes(drift)));
  absent(one(mk({ at: new Date(NOW).toISOString(), differing: [], missing: [], conflicts: [] })), 'RULES_DRIFT');
});

check('读不到规则状态 ⇒ 不瞎判差异', () => {
  const c = one(src({
    onboarding: onb({ socialRunBy: 'client', machine: 'm1', platforms: ['sohu'], taskbook: 'cron/a.md' }),
    client: [{ machine: 'm1', repo: null, hasEvidence: true, receipts: [], progress: {}, alerts: [], rulesState: null,
      heartbeats: { system: { ts: new Date(NOW).toISOString(), lane: 'system', wsVer: 'r1', pendingDelivery: 0, uncertain: 0 }, user: null } }],
    docs: docsOk()
  }));
  absent(c, 'RULES_DRIFT');
  absent(c, 'VERSION_DRIFT');
});

check('空当天 ⇒ not-started 且提醒别把「查无」当「已完成」', () => {
  const c = one(src({ onboarding: onb() }));
  assert.strictEqual(c.status, 'not-started');
  has(c, 'NO_EVIDENCE', 'warn');
});

check('跳过日命中且零证据 ⇒ 状态 skipped，缺口类异常被收掉（不是「没发够」）', () => {
  const s = src({
    onboarding: onb(), mediaTotals: { 甲企业: 5 },
    skipHits: [{ date: D, scope: 'all', reason: '周末停班（用户 1023 令）' }]
  });
  const c = one(s);
  assert.strictEqual(c.status, 'skipped', JSON.stringify(codes(c)));
  has(c, 'DAY_SKIPPED', 'skipped');
  absent(c, 'MEDIA_SHORT');
  absent(c, 'NO_DELIVERY_DOC');
  absent(c, 'NO_EVIDENCE');
  assert.strictEqual(c.blocking + c.partials, 0, JSON.stringify(codes(c)));
});

check('跳过日写着停摆却有执行证据 ⇒ 报 SKIP_BUT_WORKED，状态照常判', () => {
  const s = baseSources();
  s.skipHits = [{ date: D, scope: '甲企业', reason: '这家停了' }];
  const c = one(s);
  assert.strictEqual(c.status, 'complete', JSON.stringify(codes(c)));
  has(c, 'SKIP_BUT_WORKED', 'warn');
  absent(c, 'DAY_SKIPPED');
});

check('旧短名 scope 不猜指哪家 ⇒ 只提醒未映射', () => {
  const s = src({ onboarding: onb(), skipHits: [{ date: D, scope: 'yunyi', reason: '旧短名' }] });
  const c = one(s);
  has(c, 'SKIP_SCOPE_UNMAPPED', 'warn');
  absent(c, 'DAY_SKIPPED');
});

check('GEO 留痕上线之前的日子 ⇒ 不计媒体缺口，只说无从判断', () => {
  const s = src({
    onboarding: onb(), mediaTotals: { 甲企业: 5 }, geoEvidenceSince: '2026-10-24',
    docs: [doc('甲企业-每日发布结果-20261023.md', '回填 2/2，媒体 2 单已受理。'), doc('甲企业-媒体发布映射-20261023.md', '映射')]
  });
  const c = one(s);
  assert.strictEqual(c.summary.media.planned, null, '留痕起点之前的配额不该拿来判短');
  absent(c, 'MEDIA_SHORT');
  absent(c, 'GEO_MANIFEST_MISSING');
  has(c, 'GEO_NO_EVIDENCE_YET', 'warn');
  assert.strictEqual(c.status, 'complete', JSON.stringify(codes(c)));
});

check('留痕起点当天与之后 ⇒ 缺口照判（这条判据不会把真漏发也吞掉）', () => {
  const s = src({
    onboarding: onb(), mediaTotals: { 甲企业: 5 }, geoEvidenceSince: D,
    docs: [doc('甲企业-每日发布结果-20261023.md', '回填 2/2，媒体 2 单已受理。'), doc('甲企业-媒体发布映射-20261023.md', '映射')]
  });
  const c = one(s);
  assert.strictEqual(c.summary.media.planned, 5);
  has(c, 'MEDIA_SHORT', 'partial');
  assert.strictEqual(c.status, 'partial');
});

check('客户机 progress 条目不算「计划外补发」（否则示例企业D会显示 planned 38 却 unplanned 38）', () => {
  const s = src({
    onboarding: onb({ socialRunBy: 'client', machine: 'm1', platforms: ['sohu'], taskbook: 'cron/a.md' }),
    client: [{
      machine: 'm1', repo: null, hasEvidence: true, receipts: [], alerts: [],
      heartbeats: { system: null, user: null },
      progress: {
        '甲企业:c1:sohu': { status: 'done', url: 'https://example.com/c1', mode: 'publish', ts: T }
      }
    }]
  });
  const c = one(s);
  assert.strictEqual(c.summary.social.done, 1, JSON.stringify(c.summary.social));
  assert.deepStrictEqual(c.items.unplanned, [], JSON.stringify(c.items.unplanned));
});

check('批次文件名日期写错（281028 被解析成 2028）⇒ 按文件日期纠偏并记数据源问题', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-badname-'));
  const file = path.join(root, 'publish-pipeline', 'input', 'fixture-281028-a.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify([{ id: 'x1', title: 'X', enterprise: '夹具客户', platforms: ['sohu'] }]), 'utf8');
  const day = '2026-10-28';
  const b = ledger.dayBounds(day);
  const mtime = new Date(b.start + 3600e3);
  fs.utimesSync(file, mtime, mtime);
  const sources = ledger.loadSources({ root, bounds: b, now: b.end + 3600e3, opsRoot: path.join(root, 'ops') });
  assert.strictEqual(sources.localBatches.length, 1, JSON.stringify(sources.sourceErrors));
  assert.strictEqual(sources.localBatches[0].items[0].id, 'x1');
  assert(sources.sourceErrors.some((e) => e.includes('批次文件名日期可疑')), JSON.stringify(sources.sourceErrors));
  fs.rmSync(root, { recursive: true, force: true });
});

check('批次文件名没日期（example_e-sm-1211 形态）⇒ 按条目 id 日期计入并记数据源问题', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-nodate-'));
  const file = path.join(root, 'publish-pipeline', 'input', 'fixture-sm-1028-a.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify([
    { id: 'yy261028-a1', title: 'A', enterprise: '夹具客户', platforms: ['baijiahao'] },
    { id: 'yy261028-a2', title: 'B', enterprise: '夹具客户', platforms: ['sohu'] }
  ]), 'utf8');
  const day = '2026-10-28';
  const b = ledger.dayBounds(day);
  const sources = ledger.loadSources({ root, bounds: b, now: b.end + 3600e3, opsRoot: path.join(root, 'ops') });
  assert.strictEqual(sources.localBatches.length, 1, JSON.stringify(sources.sourceErrors));
  assert.strictEqual(sources.localBatches[0].items.length, 2);
  assert(sources.sourceErrors.some((e) => e.includes('批次文件名无日期')), JSON.stringify(sources.sourceErrors));
  fs.rmSync(root, { recursive: true, force: true });
});

check('批次文件名没日期且条目 id 不是当天 ⇒ 不许误算进今天', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-nodate-old-'));
  const file = path.join(root, 'publish-pipeline', 'input', 'fixture-sm-1027-a.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify([
    { id: 'yy261027-a1', title: 'A', enterprise: '夹具客户', platforms: ['sohu'] }
  ]), 'utf8');
  const day = '2026-10-28';
  const b = ledger.dayBounds(day);
  const sources = ledger.loadSources({ root, bounds: b, now: b.end + 3600e3, opsRoot: path.join(root, 'ops') });
  assert.strictEqual(sources.localBatches.length, 0, JSON.stringify(sources.localBatches));
  fs.rmSync(root, { recursive: true, force: true });
});

check('账号位不重复报 NO_DELIVERY_DOC（交付物是客户级的）', () => {
  const row = (ent, anomalies) => ({
    enterprise: ent, status: 'partial',
    summary: { docs: { result: [], links: [], linksInline: null, mediaMap: [] } },
    anomalies, carryover: [], items: {}
  });
  const base = row('示例企业A', [{ code: 'NO_DELIVERY_DOC', severity: 'partial', message: 'm' }]);
  const member = row('示例企业A1', [
    { code: 'NO_DELIVERY_DOC', severity: 'partial', message: 'm' },
    { code: 'PUBLISH_FAILED', severity: 'block', message: 'x' }
  ]);
  const merged = ledger.mergeRows(base, [member]);
  const dup = merged.anomalies.filter((a) => a.code === 'NO_DELIVERY_DOC').length;
  assert.strictEqual(dup, 1, `主企业一条即可，实到 ${dup}：${JSON.stringify(merged.anomalies.map((a) => a.code))}`);
  assert(merged.anomalies.some((a) => a.code === 'PUBLISH_FAILED'), '账号级真实问题不能被一起丢掉');
});

check('账号位合并：linksInline 按标量取第一个非空，不被 Set 拆成字符（1102 D7）', () => {
  const row = (inline) => ({
    enterprise: '示例企业A' + (inline || '1'), status: 'complete',
    summary: { docs: { result: ['r.md'], links: [], linksInline: inline, mediaMap: [] } },
    anomalies: [], carryover: [], items: {}
  });
  const base = row('产物库/文档/示例企业A链接-主.md');
  const merged = ledger.mergeRows(base, [row(null), row('产物库/文档/示例企业A链接-账号2.md')]);
  assert.strictEqual(merged.summary.docs.linksInline, '产物库/文档/示例企业A链接-主.md',
    `主企业有链接表时应保留它，实到 ${JSON.stringify(merged.summary.docs.linksInline)}`);
  assert(!String(merged.summary.docs.linksInline).includes(','), '标量被按字符拆成了逗号串');
  // 主企业没有、账号位有时，取账号位那份
  const merged2 = ledger.mergeRows(row(null), [row(null), row('产物库/文档/账号位链接.md')]);
  assert.strictEqual(merged2.summary.docs.linksInline, '产物库/文档/账号位链接.md');
  // 两边都没有必须是 null，不能变成空数组
  const merged3 = ledger.mergeRows(row(null), [row(null)]);
  assert.strictEqual(merged3.summary.docs.linksInline, null);
  // 数组类字段照旧合并去重（别把修复扩成回归）
  assert.deepStrictEqual(merged2.summary.docs.links, []);
  assert.deepStrictEqual(merged2.summary.docs.result, ['r.md']);
});

// ---- 1102 I7：底账两处「数字互相打脸」 ----------------------------------
// 这两条都不是算错，是**两把尺子混用**：9a 计划用告警自报、完成用逐条进度；
// 9b 三路来源按「谁最后写」覆盖而不比时间。两种都能让缺口静默消失。
const clientRow = (alerts, progress) => ({
  machine: 'm1', repo: null, hasEvidence: true,
  heartbeats: { system: { ts: new Date(NOW).toISOString(), lane: 'system', wsVer: 'v1', pendingDelivery: 0, uncertain: 0 }, user: null },
  receipts: [], progress: progress || {}, alerts: alerts || []
});
const alert = (over) => Object.assign({ time: '04:48:24', at: B.start + 4.8 * 3600e3, ent: '甲企业', done: null, total: null, partial: false, needsAuth: false, platform: null, note: '' }, over || {});

check('1102 I7-9a：告警自报 2/2、逐条只有 1 条 done ⇒ missing=1（缺口不许被自报数抵消）', () => {
  const s = src({
    onboarding: onb({ socialRunBy: 'client', machine: 'm1' }),
    client: [clientRow([
      alert({ tag: 'CREATE-DONE', batch: 'ld-1023-sq', createPlan: { sq: 2 } }),
      alert({ tag: 'COMPLETE', batch: 'ld-1023-sq', done: 2, total: 2 }),
    ], { '甲企业:i1:shunqi': { status: 'done', url: 'https://example.com/i1', ts: T } })],
    docs: docsOk()
  });
  const c = one(s);
  assert.strictEqual(c.summary.social.planned, 2);
  assert.strictEqual(c.summary.social.done, 1);
  assert.strictEqual(c.summary.social.missing, 1, `缺口应是 1，实到 ${c.summary.social.missing}`);
  assert.strictEqual(c.status, 'partial', JSON.stringify(codes(c)));
  has(c, 'CLIENT_PROGRESS_SHORT', 'partial');
});

check('1102 I7-9a 反向：该平台一条逐条记录都没有 ⇒ 退回告警计数（别凭空造缺口）', () => {
  const s = src({
    onboarding: onb({ socialRunBy: 'client', machine: 'm1' }),
    client: [clientRow([
      alert({ tag: 'CREATE-DONE', batch: 'ld-1023-sq', createPlan: { sq: 2 } }),
      alert({ tag: 'COMPLETE', batch: 'ld-1023-sq', done: 2, total: 2 }),
    ])],
    docs: docsOk()
  });
  const c = one(s);
  assert.strictEqual(c.summary.social.missing, 0, `没有逐条记录时应信收尾行，实到 ${c.summary.social.missing}`);
  absent(c, 'CLIENT_PROGRESS_SHORT');
});

check('1102 I7-9b：1 分钟前 failed 压过 1 小时前 done ⇒ failed 含该 key、status=blocked', () => {
  const s = src({
    localBatches: batch([item('a1', 'sohu')]),
    progress: { '甲企业:a1:sohu': { status: 'done', url: 'https://example.com/a1', mode: 'publish', ts: B.start + 3600e3 } },
    feedEvents: [{ phase: 'item-end', ent: '甲企业', itemId: 'a1', platform: 'sohu', status: 'failed', err: '登录态失效', ts: T }],
    onboarding: onb(), docs: docsOk()
  });
  const c = one(s);
  assert.strictEqual(c.summary.social.failed, 1, `旧实现会让旧 done 盖掉新 failed，实到 failed=${c.summary.social.failed}`);
  has(c, 'PUBLISH_FAILED', 'block');
  assert.strictEqual(c.status, 'blocked', JSON.stringify(codes(c)));
});

check('1102 I7-9b 边界：同一秒内 failed 与 done 并存 ⇒ 失败优先（别被同秒的成功抹掉）', () => {
  const s = src({
    localBatches: batch([item('a1', 'sohu')]),
    progress: { '甲企业:a1:sohu': { status: 'done', url: 'https://example.com/a1', mode: 'publish', ts: T } },
    feedEvents: [{ phase: 'item-end', ent: '甲企业', itemId: 'a1', platform: 'sohu', status: 'failed', err: 'x', ts: T }],
    onboarding: onb(), docs: docsOk()
  });
  const c = one(s);
  assert.strictEqual(c.summary.social.failed, 1);
  assert.strictEqual(c.summary.social.done, 0);
});

// ---- 1102 H2 / I5：混合承接与顺企班进底账 ------------------------------
const onbYunyi = (over) => ({ rows: [Object.assign({
  enterprise: '示例企业A', socialRunBy: 'client', machine: 'yunyi', platforms: ['shunqi'],
}, over || {})], errors: [] });

check('1102 H2：socialRunBy=client 只覆盖 platforms 列出的平台，06:00 那批仍记公司机', () => {
  const s = src({
    onboarding: onbYunyi({ platformRunBy: { shunqi: 'client', sohu: 'company' } }),
    localBatches: batch([{ id: 'a1', title: 'T1', enterprise: '示例企业A', platforms: ['sohu'] },
      { id: 'a2', title: 'T2', enterprise: '示例企业A', platforms: ['shunqi'] }]),
    progress: {
      '示例企业A:a1:sohu': { status: 'done', url: 'https://example.com/a1', ts: T },
      '示例企业A:a2:shunqi': { status: 'done', url: 'https://example.com/a2', ts: T },
    },
    docs: docsOk(), geoManifests: [], orders: [], mediaTotals: {}
  });
  const c = one(s);
  assert.strictEqual(c.socialRunBy, 'mixed', `整家客户不该被一刀切成客户机，实到 ${c.socialRunBy}`);
  assert.strictEqual(c.summary.social.byPlatform.sohu.runBy, 'company', 'sohu 是公司机 06:00 那批');
  assert.strictEqual(c.summary.social.byPlatform.shunqi.runBy, 'client', 'shunqi 才交给客户机');
  assert.strictEqual(c.machine, 'yunyi');
});

check('1102 H2 反向：没写 platformRunBy 时沿用 socialRunBy（旧清单行为不变，别把存量判成异常）', () => {
  const s = src({
    onboarding: onbYunyi(),
    localBatches: batch([{ id: 'a1', title: 'T1', enterprise: '示例企业A', platforms: ['sohu'] }]),
    progress: { '示例企业A:a1:sohu': { status: 'done', url: 'https://example.com/a1', ts: T } },
    docs: docsOk(), geoManifests: [], orders: [], mediaTotals: {}
  });
  const c = one(s);
  assert.strictEqual(c.socialRunBy, 'client', '没写覆盖就是客户机（与 1030 之前一致）');
  assert.strictEqual(c.summary.social.byPlatform.sohu.runBy, 'client');
});

check('1102 I5：顺企 04:30 班进底账（目标/已发/剩余/暂停账号都看得见）', () => {
  const s = src({
    onboarding: onbYunyi(),
    shunqi: {
      target: { accounts: {
        '示例企业A': { product: 16, news: 9 },
        '示例企业A1': { product: 76, news: 39 },
        '示例企业A2': { product: 16, news: 9, paused: true },
      } },
      status: 'partial', note: '本轮记 partial', at: '2026/10/23 16:05:00'
    },
    progress: {
      '示例企业A:yy261023-shunqi-x1:shunqi': { status: 'done', ts: T },
      '示例企业A:yy261023-shunqi-x2:shunqi': { status: 'done', ts: T },
    },
    docs: docsOk(), geoManifests: [], orders: [], mediaTotals: {}
  });
  const c = one(s);
  assert(c.summary.shunqi, '底账里必须有顺企块：' + JSON.stringify(c.summary.shunqi));
  assert.strictEqual(c.summary.shunqi.planned, 16 + 9 + 76 + 39, '暂停账号不计入目标');
  assert.strictEqual(c.summary.shunqi.done, 2);
  assert.strictEqual(c.summary.shunqi.remaining, 138);
  assert.deepStrictEqual(c.summary.shunqi.paused, ['示例企业A2']);
  assert.strictEqual(c.status, 'partial', JSON.stringify(codes(c)));
  has(c, 'SHUNQI_SHORT', 'partial');
});

check('1102 I5：顺企台账写 complete 但还差篇 ⇒ 计数为准并单独提醒（1102 事故原形）', () => {
  const s = src({
    onboarding: onbYunyi(),
    shunqi: {
      target: { accounts: { '示例企业A': { product: 4, news: 0 } } },
      status: 'complete', note: '本轮记 complete', at: '2026/10/23 15:22:00'
    },
    progress: { '示例企业A:yy261023-shunqi-x1:shunqi': { status: 'done', ts: T } },
    docs: docsOk(), geoManifests: [], orders: [], mediaTotals: {}
  });
  const c = one(s);
  assert.strictEqual(c.summary.shunqi.remaining, 3);
  has(c, 'SHUNQI_LEDGER_MISMATCH', 'warn');
});

check('1102 I5：顺企目标表读不到 ⇒ 单独提醒，不冒充「今天 0 篇」', () => {
  const s = src({
    onboarding: onbYunyi(),
    shunqi: { error: '顺企目标表读不到：不存在' },
    localBatches: batch([{ id: 'a1', title: 'T1', enterprise: '示例企业A', platforms: ['sohu'] }]),
    progress: { '示例企业A:a1:sohu': { status: 'done', url: 'https://example.com/a1', ts: T } },
    docs: docsOk(), geoManifests: [], orders: [], mediaTotals: {}
  });
  const c = one(s);
  has(c, 'SHUNQI_SOURCE_MISSING', 'warn');
  assert(c.summary.shunqi && c.summary.shunqi.error && c.summary.shunqi.planned === undefined,
    '读不到要留 error，不能变成 0/0：' + JSON.stringify(c.summary.shunqi));
});

// ---- 1112：外部机＝OpenChamber 远程实例（回传证据不再是状态判据）--------------------
const remoteFixture = {
  mode: 'openchamber-remote',
  relay: { url: 'ws://fixture:8788/ws', status: 'unverified' },
  instances: [
    { machine: 'yunyi', label: '示例企业A机', control: 'openchamber-remote' },
    { machine: 'longding', label: '示例企业D机', control: 'openchamber-remote' }
  ], errors: []
};
const remoteSrc = () => src({
  onboarding: onbYunyi(),
  remote: remoteFixture,
  client: [{ machine: 'yunyi', repo: null, hasEvidence: false, heartbeats: { system: null, user: null }, receipts: [], progress: {}, alerts: [] }]
});
const oneRemote = (s) => {
  const r = ledger.build({ root: TMP, date: D, bounds: B, now: NOW, sources: s, remote: remoteFixture });
  return r.customers[0];
};

check('1112：远程实例承接 + 公司机零证据 ⇒ 状态 remote，不是「没干活」', () => {
  const c = oneRemote(remoteSrc());
  assert.strictEqual(c.status, 'remote', JSON.stringify(codes(c)));
  assert.strictEqual(c.control.mode, 'openchamber-remote');
  assert.strictEqual(c.control.instance.label, '示例企业A机');
  has(c, 'REMOTE_INSTANCE_CONTROL', 'warn');
  absent(c, 'NO_EVIDENCE');
  absent(c, 'CLIENT_EVIDENCE_MISSING');
  absent(c, 'CLIENT_NO_HEARTBEAT');
});

check('1112：停更的裸仓不再触发 SHUNQI_SHORT / 台账误判恒真告警', () => {
  const s = remoteSrc();
  s.shunqi = {
    target: { accounts: { '示例企业A': { product: 4, news: 0 } } },
    status: 'complete', note: '停在 1110 的旧台账', at: '2026/10/23 15:22:00'
  };
  s.progress = { '示例企业A:yy261023-shunqi-x1:shunqi': { status: 'done', ts: T } };
  const c = oneRemote(s);
  absent(c, 'SHUNQI_SHORT');
  absent(c, 'SHUNQI_LEDGER_MISMATCH');
  has(c, 'REMOTE_INSTANCE_CONTROL', 'warn');
});

check('1209：远程实例抑制掉的回传缺口不再误报 LOG_OPTIMISTIC（示例企业A客户行 complete）', () => {
  const s = remoteSrc();
  s.dailyLog = [{ customer: '示例企业A', status: 'complete', note: '17/17', at: '' }];
  const c = oneRemote(s);
  absent(c, 'CLIENT_EVIDENCE_MISSING');
  absent(c, 'LOG_OPTIMISTIC');
});

check('1209 反向：非远程实例下日台账 complete 但确有 partial ⇒ LOG_OPTIMISTIC 仍要报', () => {
  const s = remoteSrc();
  s.remote = { mode: 'legacy-return', instances: [], relay: {} };
  s.dailyLog = [{ customer: '示例企业A', status: 'complete', note: '17/17', at: '' }];
  const c = ledger.build({ root: TMP, date: D, bounds: B, now: NOW, sources: s, remote: s.remote }).customers[0];
  has(c, 'CLIENT_EVIDENCE_MISSING', 'partial');
  has(c, 'LOG_OPTIMISTIC', 'warn');
});

check('1112：策略退回 legacy-return ⇒ 一条告警都不压（fail-closed 反向）', () => {
  const s = remoteSrc();
  s.remote = { mode: 'legacy-return', instances: [], relay: {} };
  const c = ledger.build({ root: TMP, date: D, bounds: B, now: NOW, sources: s, remote: s.remote }).customers[0];
  has(c, 'CLIENT_EVIDENCE_MISSING', 'partial');
  has(c, 'NO_EVIDENCE', 'warn');
  absent(c, 'REMOTE_INSTANCE_CONTROL');
});

check('1112：collect({sources}) 没显式带策略时不混入真机策略（旧判据保持可红）', () => {
  const s = remoteSrc();
  delete s.remote;   // 夹具没声明策略 ⇒ 不该被仓内真机名单改写
  const r = ledger.collect({ sources: s, root: TMP, date: D, now: NOW });
  assert.strictEqual(r.totals.remote, 0);
  assert(r.customers[0].status !== 'remote', '注入快照不该被真机策略改写');
  assert(!codes(r.customers[0]).includes('REMOTE_INSTANCE_CONTROL'));
});

check('1112：报告层带 remote 块 + totals.remote 计数', () => {
  const r = ledger.build({ root: TMP, date: D, bounds: B, now: NOW, sources: remoteSrc(), remote: remoteFixture });
  assert.strictEqual(r.remote.mode, 'openchamber-remote');
  assert.strictEqual(r.totals.remote, 1);
  assert.ok(ledger.renderText(r).includes('远程实例 1'));
});

console.log(`\n${passed} 通过 / ${skipped} 显式跳过 / ${total} 总计`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
if (passed + skipped !== total) process.exit(1);