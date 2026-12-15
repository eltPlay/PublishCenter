'use strict';
// test-customer-onboarding.js —— 客户接入清单校验器的自测（1023 第二轮）。
// 每条都造一份临时根，把校验器的一个分支逼红一次：漏登记、两处漂、路径不存在……都必须判负。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ob = require('../lib/customer-onboarding');

let passed = 0, total = 0;
const roots = [];
function check(name, fn) {
  total++;
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { console.log('  FAIL ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}
function W(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8');
}
const MP = '.workbuddy/skills/geo-article-publish/references/media-plan.json';
const clientRow = { schema: 1, enterprise: '甲企业', socialRunBy: 'client', machine: 'm1', platforms: ['sohu', 'csdn'], taskbook: 'cron/a.md', mediaPlan: MP, machineTokenIssuedAt: '2026-10-23' };
const companyRow = { schema: 1, enterprise: '乙企业', socialRunBy: 'company', mediaPlan: MP };

function makeRoot(customers, over) {
  const o = over || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onboarding-'));
  roots.push(root);
  const pp = path.join(root, 'publish-pipeline');
  W(path.join(pp, 'auth-manager', 'enterprises.json'), o.enterprises === undefined ? { list: ['甲企业', '乙企业'] } : o.enterprises);
  W(path.join(pp, 'auth-manager', 'client-scope.json'), o.scopeRaw !== undefined ? o.scopeRaw : (o.scope === undefined ? { m1: clientScopeRow() } : o.scope));
  W(path.join(pp, 'cron', 'a.md'), '# 任务书\n- 只发 sohu csdn\n');
  W(path.join(root, '.workbuddy/skills/geo-article-publish/references/media-plan.json'), o.mediaPlan === undefined ? { 甲企业: { total: 5 }, 乙企业: { total: 3 } } : o.mediaPlan);
  // 1026 起校验器会去令牌目录核实「登记说已发」是否真在位；夹具默认给一个在位的 m1.txt，
  // 需要造「没发」那一型时用 over.tokens（数组＝目录里有哪些 <machine>.txt）。
  const tokensDir = o.tokensDir === undefined ? path.join(root, 'ops', 'tokens') : o.tokensDir;
  if (tokensDir) {
    fs.mkdirSync(tokensDir, { recursive: true });          // 目录存在＝这台公司机挂了共享位
    for (const m of (o.tokens || ['m1'])) W(path.join(tokensDir, m + '.txt'), 'x'.repeat(64));
  }
  if (customers) for (const [name, body] of Object.entries(customers)) W(path.join(pp, 'customers', name), body);
  else fs.mkdirSync(path.join(pp, 'customers'), { recursive: true });
  return root;
}
function clientScopeRow(over) {
  return Object.assign({ machine: 'm1', enterprise: '甲企业', platforms: ['sohu', 'csdn'], taskbook: 'cron/a.md' }, over || {});
}
function bad(root, ...needles) {
  const r = ob.validate({ root, tokensDir: path.join(root, 'ops', 'tokens') });
  assert.strictEqual(r.ok, false, '本应判负却通过：' + JSON.stringify(r.errors));
  for (const n of needles) assert(r.errors.some((e) => e.includes(n)), `报错里没有「${n}」：${JSON.stringify(r.errors)}`);
  return r;
}

check('正常两家（一客户机一公司机）通过', () => {
  const root = makeRoot({ 'jia.json': clientRow, 'yi.json': companyRow });
  const r = ob.validate({ root, tokensDir: path.join(root, 'ops', 'tokens') });
  assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
  assert.strictEqual(r.rows.length, 2);
  assert.deepStrictEqual(r.rows.map((x) => x.enterprise).sort(), ['乙企业', '甲企业']);
  assert.strictEqual(r.warnings.length, 0);
});

check('清单目录缺失＝判负（不是「暂无客户」）', () => {
  const root = makeRoot(null);
  bad(root, '接入清单为空');
});

check('企业不在 enterprises.json ⇒ 判负', () => {
  bad(makeRoot({ 'x.json': { ...companyRow, enterprise: '丙企业' } }), '不在 auth-manager/enterprises.json');
});

check('同一企业登记两次 ⇒ 判负', () => {
  bad(makeRoot({ 'a.json': companyRow, 'b.json': { ...companyRow, notes: '副本' } }), '重复登记');
});

check('未登记字段 ⇒ 判负（防清单悄悄长胖）', () => {
  bad(makeRoot({ 'a.json': { ...companyRow, owner: '张三' } }), '未登记的字段');
});

check('schema 与 socialRunBy 非法 ⇒ 判负', () => {
  bad(makeRoot({ 'a.json': { ...companyRow, schema: 2 } }), 'schema 必须是 1');
  bad(makeRoot({ 'a.json': { ...companyRow, socialRunBy: 'vendor' } }), 'socialRunBy 只能是 company 或 client');
  bad(makeRoot({ 'a.json': { enterprise: '乙企业', socialRunBy: 'company' } }), 'schema 必须是 1');
});

check('1102 H2：platformRunBy 合法时通过，且行里带出来（底账按平台标承接方）', () => {
  const row = { ...clientRow, platforms: ['shunqi', 'sohu'], platformRunBy: { shunqi: 'client', csdn: 'company' } };
  const root = makeRoot({ 'jia.json': row }, { scope: { m1: clientScopeRow({ platforms: ['shunqi', 'sohu'] }) } });
  const r = ob.validate({ root, tokensDir: path.join(root, 'ops', 'tokens') });
  // csdn 不在 client-scope 里 ⇒ company 覆盖合法；shunqi 在 scope 里 ⇒ client 合法
  assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
  assert.deepStrictEqual(r.rows[0].platformRunBy, { shunqi: 'client', csdn: 'company' });
});

check('1102 H2：platformRunBy 与承接正本相反/写错 ⇒ 判负', () => {
  // client 的平台没列进 platforms：底账会以为它没交出去
  bad(makeRoot({ 'a.json': { ...clientRow, platforms: ['sohu'], platformRunBy: { csdn: 'client' } } },
    { scope: { m1: clientScopeRow({ platforms: ['sohu', 'csdn'] }) } }), 'platforms 里没列它');
  // 说 company，但 client-scope 已经把该平台交掉了
  bad(makeRoot({ 'a.json': { ...clientRow, platformRunBy: { sohu: 'company' } } }), '两处相反');
  // 平台名写错
  bad(makeRoot({ 'a.json': { ...clientRow, platformRunBy: { shunqi2: 'client' } } }), '不在 platforms.js');
  // 值不是 company/client
  bad(makeRoot({ 'a.json': { ...clientRow, platformRunBy: { sohu: 'vendor' } } }), '只能是 company 或 client');
  // 公司机客户不必再写 company 覆盖
  bad(makeRoot({ 'a.json': { ...companyRow, platformRunBy: { sohu: 'company' } } }), '不必再写');
});

check('client 缺 machine/platforms/taskbook/令牌登记 ⇒ 四处各判一条', () => {
  const r = bad(makeRoot({ 'a.json': { schema: 1, enterprise: '甲企业', socialRunBy: 'client', mediaPlan: MP } }), 'machine');
  assert(r.errors.some((e) => e.includes('platforms')), JSON.stringify(r.errors));
  assert(r.errors.some((e) => e.includes('taskbook')), JSON.stringify(r.errors));
  assert(r.errors.some((e) => e.includes('按机令牌')), JSON.stringify(r.errors));
  assert.strictEqual(r.errors.length, 4, JSON.stringify(r.errors));
});

check('client 机器与 client-scope 不一致 ⇒ 判负（两处必须同批）', () => {
  bad(makeRoot({ 'a.json': clientRow }, { scope: { m2: clientScopeRow({ machine: 'm2' }) } }), 'client-scope 的 m2');
});

check('client 平台集合与 client-scope 不等 ⇒ 判负', () => {
  bad(makeRoot({ 'a.json': { ...clientRow, platforms: ['sohu'] } }), 'platforms 与 client-scope 不等');
});

check('client 但 client-scope 里根本没这家 ⇒ 判负', () => {
  bad(makeRoot({ 'a.json': clientRow }, { scope: {} }), 'client-scope.json 里没有这家');
});

check('taskbook 文件不存在 ⇒ 判负', () => {
  bad(makeRoot({ 'a.json': { ...clientRow, taskbook: 'cron/missing.md' } }), '任务书不存在');
});

check('taskbook 与 client-scope 写的不是同一份 ⇒ 判负', () => {
  bad(makeRoot({ 'a.json': { ...clientRow, taskbook: 'cron/other.md' } }), 'taskbook 与 client-scope');
});

check('company 却写了 machine/platforms ⇒ 判负（防第二本承接账）', () => {
  bad(makeRoot({ 'a.json': { ...companyRow, machine: 'm1' } }), '不得写 machine');
  bad(makeRoot({ 'a.json': { ...companyRow, platforms: ['sohu'] } }), '不得写 platforms');
});

check('company 但 client-scope 已把这家交出去 ⇒ 判负', () => {
  bad(makeRoot({ 'a.json': { ...companyRow, enterprise: '甲企业' } }), '已把 甲企业');
});

check('平台名不在 platforms.js ⇒ 判负（哪怕与 client-scope 完全一致）', () => {
  const scope = { m1: clientScopeRow({ platforms: ['sohu', 'feishu'] }) };
  bad(makeRoot({ 'a.json': { ...clientRow, platforms: ['sohu', 'feishu'] } }, { scope }), '不在 platforms.js');
});

check('mediaPlan 缺失/文件不存在/没有 total ⇒ 各判一条', () => {
  bad(makeRoot({ 'a.json': { schema: 1, enterprise: '乙企业', socialRunBy: 'company' } }), 'mediaPlan 必填');
  bad(makeRoot({ 'a.json': { ...companyRow, mediaPlan: 'nope.json' } }), '不存在');
  bad(makeRoot({ 'a.json': companyRow }, { mediaPlan: { 乙企业: {} } }), '里没有 乙企业.total');
});

check('notes 非字符串 ⇒ 判负', () => {
  bad(makeRoot({ 'a.json': { ...companyRow, notes: 7 } }), 'notes 必须是字符串');
});

check('两家客户抢同一台机器 ⇒ 判负', () => {
  const scope = { m1: clientScopeRow(), m1b: clientScopeRow({ machine: 'm1', enterprise: '乙企业' }) };
  bad(makeRoot({ 'a.json': clientRow, 'b.json': { ...clientRow, enterprise: '乙企业', machine: 'm1' } }, { scope }), '已被别的客户占用');
});

check('客户机承接却没登记按机令牌 ⇒ 判负（严格模式下它第二天就整条通道 401）', () => {
  const { machineTokenIssuedAt, ...noTok } = clientRow;
  bad(makeRoot({ 'a.json': noTok }), '必须先发按机令牌');
  bad(makeRoot({ 'a.json': { ...clientRow, machineTokenIssuedAt: '10-23' } }), 'machineTokenIssuedAt');
});

check('登记说已发、令牌文件却不在 ⇒ 判负（两处必须一致）', () => {
  const root = makeRoot({ 'a.json': clientRow }, { tokens: [] });
  const r = ob.validate({ root, tokensDir: path.join(root, 'ops', 'tokens') });
  assert.strictEqual(r.ok, false, '目录在、文件没在 ⇒ 必须判负');
  assert(r.errors.some((e) => e.includes('不存在')), JSON.stringify(r.errors));
});

check('令牌目录不可达 ⇒ 只提醒不判负（换机/没挂共享位时别把清单钉死）', () => {
  const root = makeRoot({ 'a.json': clientRow });
  const r = ob.validate({ root, tokensDir: path.join(root, 'no-such-tokens') });
  assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
  assert(r.warnings.some((w) => w.includes('令牌目录不可达')), JSON.stringify(r.warnings));
});

check('client-scope 正本坏了 ⇒ fail-closed（绝不按「没有承接」放行）', () => {
  bad(makeRoot({ 'a.json': companyRow }, { scopeRaw: '{"m1": ' }), '承接范围正本不可用');
});

check('enterprises.json 读不到 ⇒ 判负', () => {
  bad(makeRoot({ 'a.json': companyRow }, { enterprises: '[]' }), '企业清单');
});

check('client-scope 有行但清单没登记 ⇒ 只提醒不判负', () => {
  const root = makeRoot({ 'b.json': companyRow });
  const r = ob.validate({ root });
  assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
  assert.strictEqual(r.warnings.length, 1, JSON.stringify(r.warnings));
  assert(r.warnings[0].includes('甲企业'));
});

check('单个文件坏 JSON ⇒ 只坏这一行，别家照常', () => {
  const root = makeRoot({ 'broken.json': '{oops', 'b.json': companyRow });
  const r = ob.validate({ root });
  assert.strictEqual(r.ok, false);
  assert(r.errors.some((e) => e.includes('broken.json 读不了')), JSON.stringify(r.errors));
  assert.strictEqual(r.rows.length, 1);
});

for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }); } catch (_) {} }
console.log(`\n${passed}/${total} 项通过`);
if (passed !== total) process.exit(1);