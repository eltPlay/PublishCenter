'use strict';
/**
 * test-day-dashboard-remote.js —— 1211 回归夹具：远程卡片「计划完成率」的取数口径 + 旧实例快照摘除
 *
 * 为什么要有（两处都是实测踩出来的静默失效）：
 *  ① 12-11 首跑同一天并列出现两个数：公司侧底账（早班快照）35/38 与 remote-status 现取 36/38。
 *     卡片到底吃谁，页面上没有任何留痕 ⇒ 没人知道该信哪个。本夹具把三种局面钉死：
 *       采集件带 planned ⇒ 吃采集件；旧采集件不带 planned ⇒ 回落本机底账；只带一半 ⇒ 明说混用。
 *     断言故意用「底账 20/5、采集件 38/36」这种**两边数字都不同**的夹具：走错分支一定变红。
 *  ② 旧 `auth-state/remote-instances.json` 停更在 11-12（693 小时），却还挂在数据源表里写「已读取」
 *     ——看着像有第二个远程来源。夹具把该文件**故意留在夹具根**，断言正文与数据源表都不再出现它。
 *
 * 跑法：runtime\node\node.exe publish-pipeline\scripts\test-day-dashboard-remote.js
 * 退码：0 全过；1 有断言失败。
 *
 * 1214 追加三组（同日两处用户报的失效）：
 *  [I] 停发日（周末／跳过日）：当日无 content-ledger／daily-watch 属排班结果，不进完整性门、
 *      --verify 通过、早报走「停发日简版」（只列当日真有动作的客户）；跳过日台账 scope=all 同判。
 *  [J] 排班日照旧判红——防 I 的豁免外溢成「永远放行」。
 *  [K] 01 区行内标签「顺企 210/210（示例企业A机）」：客户机那条线收起时也要看得见，但完成/计划列
 *      的口径（公司机 12/17）不许动；同一工作流的两种测量（示例企业D）不补标签。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WS = path.join(__dirname, '..', '..');
const NODE = process.execPath;
// DASH_TOOL 只服务「修前红证」：把改动前的 day_dashboard.js 拷到临时树，用同一套断言再跑一遍，
// 证明这些断言真的会红（同 test-delivery-report-cli.js 的 DELIVERY_TOOL 约定）。
const DASH = process.env.DASH_TOOL ? path.resolve(process.env.DASH_TOOL) : path.join(__dirname, 'day_dashboard.js');
const D = '2099-01-15';                    // 远期日期：真仓的当日数据不可能混进夹具
const COMPACT = '20990115';
const MONTH = '2099-01';

let pass = 0; let fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'day-dash-remote-'));

// 1214 新增夹具要用：夹具日的星期（排班表按它写）、全周表、往夹具根补文件、早报生成器本体
const WD = new Date(2099, 0, 15).getDay();          // 与 D＝2099-01-15 同一天
const ALL_WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];
const cron = require(path.join(__dirname, 'daily_dashboard_cron.js'));

/** 往夹具根补文件（值是对象就当 JSON 写）。停发日夹具要往根里塞 daily-plan／skip-days／媒体映射。 */
function addFiles(root, files) {
  for (const [rel, body] of Object.entries(files || {})) {
    const f = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8');
  }
  return root;
}

/**
 * 造一个夹具根。`stub-report.json` 是假的 delivery_report 输出——day_dashboard 只认
 * `customers[].summary.social`，把它做成 canned 件就能把「底账 planned」这一路精确钉住，
 * 不必拖整个交付底账进来（那会把夹具变成第二份底账实现）。
 */
function makeRoot(name, report, statuses) {
  const r = path.join(TMP, name);
  fs.mkdirSync(path.join(r, 'publish-pipeline', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(r, 'publish-pipeline', 'out'), { recursive: true });
  fs.mkdirSync(path.join(r, 'publish-pipeline', 'auth-state'), { recursive: true });
  fs.mkdirSync(path.join(r, '产物库', '文档', '_运营', '映射台账', MONTH), { recursive: true });
  fs.writeFileSync(path.join(r, 'publish-pipeline', 'scripts', 'delivery_report.js'),
    "const fs=require('fs'),p=require('path');\n" +
    "process.stdout.write(fs.readFileSync(p.join(__dirname,'..','..','stub-report.json'),'utf8'));\n", 'utf8');
  fs.writeFileSync(path.join(r, 'stub-report.json'), JSON.stringify(report), 'utf8');
  // 已停更的旧快照故意留在位——它该被看板彻底无视，而不是被顺手读出来。
  fs.writeFileSync(path.join(r, 'publish-pipeline', 'auth-state', 'remote-instances.json'),
    JSON.stringify({ checkedAt: '2026-11-12T04:18:44.039Z', relay: { status: 'ok' },
      instances: { longding: { status: 'unverified' }, yunyi: { status: 'unverified' } } }), 'utf8');
  for (const [machine, obj] of Object.entries(statuses || {})) {
    fs.writeFileSync(path.join(r, 'publish-pipeline', 'out', `remote-status-${COMPACT}-${machine}.json`),
      JSON.stringify(obj, null, 2), 'utf8');
  }
  return r;
}

function runDash(root, extraArgs) {
  const out = path.join(root, 'out.html');
  const res = spawnSync(NODE, [DASH, '--root', root, '--date', D, '--out', out].concat(extraArgs || []), {
    cwd: WS, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let html = '';
  try { html = fs.readFileSync(out, 'utf8'); } catch (_) { /* 出图失败由下面的退码断言兜 */ }
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '', html };
}

function machineOf(jsonModel, key) {
  return (((jsonModel.remote || {}).machines) || []).find((m) => m.key === key) || null;
}
function social(planned, done, extra) {
  return Object.assign({ planned, done, failed: 0, missing: 0, draft: 0, noLink: 0, byPlatform: {} }, extra || {});
}
function reportOf(customers) {
  return { customers: customers.map((c) => ({ enterprise: c.name, status: 'partial', summary: { social: c.social } })), totals: {}, sourceErrors: [] };
}
function status(machine, clients, totals, over) {
  return Object.assign({
    machine: machine === 'longding' ? 'WORKSTATION-A' : 'WORKSTATION-A',
    date: D, generatedAt: `${D}T22:00:00+08:00`, producer: 'board_daily.js',
    source: ['publish-pipeline/progress.json'],
    clients: clients.map((c) => Object.assign({ failed: 0, draft: 0, missingLinks: 0, platforms: {}, blockers: [] }, c)),
    totals, notes: [],
  }, over || {});
}

// ── 夹具 A：采集件自带 planned ⇒ 吃采集件，且不许回落底账 ────────────────
console.log('\n[A] 采集件带 planned（新格式，board_daily.js 产出）');
{
  const root = makeRoot('a',
    reportOf([{ name: '夹鼎', social: social(20, 5) }]),          // 底账故意给一套完全不同的数
    { longding: status('longding', [{ name: '夹鼎', done: 36, planned: 38, pending: 0, platforms: { shunqi: 30 } }],
      { done: 36, failed: 3, draft: 0, missingLinks: 0, planned: 38, pending: 0, links: 36 },
      { collectedVia: 'view-mirror', verified: false }) });
  const j = runDash(root, ['--json']);
  assert('退码 0（夹具能出图）', j.code === 0, { code: j.code, err: j.stderr.slice(-300) });
  let model = null; try { model = JSON.parse(j.stdout); } catch (_) { /* 下面断言会红 */ }
  const m = model && machineOf(model, 'longding');
  assert('--json：该机 planned＝采集件的 38（不是底账的 20）', m && m.planned === 38, m && { planned: m.planned });
  assert('--json：plannedFromFeed＝true', m && m.plannedFromFeed === true, m && m.plannedFromFeed);
  assert('--json：pending 透传＝0', m && m.pending === 0, m && m.pending);
  const h = runDash(root, []);
  assert('HTML：完成率＝36/38 · 95%', h.html.includes('36/38 · 95%'), (h.html.match(/\d+\/\d+ · \d+%/) || [])[0]);
  assert('HTML：留痕「计划口径＝采集件 planned」', h.html.includes('计划口径＝采集件 planned'));
  assert('HTML：verified:false ⇒ 标未核实', h.html.includes('未核实（view 镜像回落）'));
  // 「5/20」在本机客户行里出现是**对的**（夹具把同名客户也塞进了底账）；
  // 要钉的是远程卡片这一段不许再出现底账那套数，所以把断言限定在远程区块内。
  const blk = h.html.slice(h.html.indexOf('远程机发布情况'), h.html.indexOf('数据来源与生成信息'));
  assert('HTML：远程区块内不出现底账那套 5/20', blk.length > 200 && !blk.includes('5/20'), (blk.match(/\d+\/\d+/g) || []).slice(0, 6));
  assert('HTML：旧 OpenChamber 实例快照整段已摘', !h.html.includes('旧 OpenChamber'));
  assert('HTML：数据源表不再列 remote-instances', !h.html.includes('remote-instances.json') && !h.html.includes('旧实例快照'));
}

// ── 夹具 B：旧采集件不带 planned ⇒ 必须回落本机底账并说明原因 ──────────────
console.log('\n[B] 旧格式采集件（12-10 TRAE 那种，无 planned）');
{
  const root = makeRoot('b',
    reportOf([{ name: '夹毅', social: social(20, 18) }]),
    { yunyi: { machine: 'WORKSTATION-A', date: D, generatedAt: `${D}T16:53:56+08:00`,
      clients: [{ name: '夹毅', done: 210, failed: 0, draft: 0, missingLinks: 0, platforms: { shunqi: 210 } }],
      totals: { done: 210, failed: 0, draft: 0, missingLinks: 0 }, notes: [] } });
  const j = runDash(root, ['--json']);
  let model = null; try { model = JSON.parse(j.stdout); } catch (_) { /* 断言会红 */ }
  const m = model && machineOf(model, 'yunyi');
  assert('--json：planned＝null（没数就说没数，不许编）', m && m.planned === null, m && { planned: m.planned });
  assert('--json：plannedFromFeed＝false', m && m.plannedFromFeed === false, m && m.plannedFromFeed);
  const h = runDash(root, []);
  assert('HTML：回落到本机底账 18/20 · 90%', h.html.includes('18/20 · 90%'), (h.html.match(/\d+\/\d+ · \d+%/) || [])[0]);
  assert('HTML：留痕「本机底账（采集件为旧格式，未带 planned）」', h.html.includes('计划口径＝本机底账'));
  assert('HTML：新格式件才有未核实标记，旧件不标', !h.html.includes('未核实（view 镜像回落）'));
}

// ── 夹具 C：同机一个客户带 planned、一个不带 ⇒ 必须明说混用 ────────────────
console.log('\n[C] 同机混用（一个客户带 planned、一个不带）');
{
  const root = makeRoot('c',
    reportOf([{ name: '夹乙', social: social(20, 10) }]),
    { longding: status('longding', [
      { name: '夹甲', done: 9, planned: 10, pending: 1, platforms: { shunqi: 9 } },
      { name: '夹乙', done: 10, platforms: { shunqi: 10 } }],
      { done: 19, failed: 0, draft: 0, missingLinks: 0, planned: 10, pending: 1 }) });
  const h = runDash(root, []);
  assert('HTML：计划合计＝采集件 10 ＋底账 20＝30，完成 19 ⇒ 19/30 · 63%', h.html.includes('19/30 · 63%'), (h.html.match(/\d+\/\d+ · \d+%/) || [])[0]);
  assert('HTML：明说「采集件＋本机底账」', h.html.includes('计划口径＝采集件＋本机底账'));
  const j = runDash(root, ['--json']);
  let model = null; try { model = JSON.parse(j.stdout); } catch (_) { /* 断言会红 */ }
  const m = model && machineOf(model, 'longding');
  assert('--json：machine.planned 只计采集件自带的那份（10）', m && m.planned === 10, m && { planned: m.planned });
}

// ── 夹具 D：两台采集件都缺席 ⇒ 不许假绿 ──────────────────────────────────
console.log('\n[D] 两台采集件都缺失');
{
  const root = makeRoot('d', reportOf([{ name: '夹鼎', social: social(20, 5) }]), {});
  const j = runDash(root, ['--json']);
  let model = null; try { model = JSON.parse(j.stdout); } catch (_) { /* 断言会红 */ }
  const ms = ((model || {}).remote || {}).machines || [];
  assert('两机 available 都为 false', ms.length === 2 && ms.every((m) => m.available === false), ms.map((m) => [m.key, m.available]));
  assert('remote.planned＝null（无数据不许出百分比）', model && model.remote.planned === null, model && model.remote.planned);
  const h = runDash(root, []);
  assert('HTML：明确写「未找到 remote-status-…」', h.html.includes('未找到 remote-status-20990115-longding.json'));
}

// ── 夹具 E：远端快照新鲜度守卫（1211） ──────────────────────────────────
// 为什么要这三条：采集件「存在」不等于「是今天的」。日期、核实标记、快照龄任一不对，
// 看板都不该把它当今日数据部署/推送；这里逐条逼出完整性告警，并确认 --verify 会计入 FAIL。
console.log('\n[E] 远端快照新鲜度：日期 / 核实 / 快照龄');
{
  const nowIso = () => new Date().toISOString();
  const staleIso = () => new Date(Date.now() - 19 * 3600 * 1000).toISOString();
  const one = (over) => status('longding',
    [{ name: '夹鼎', done: 38, planned: 38, pending: 0, platforms: { shunqi: 30 } }],
    { done: 38, failed: 1, draft: 2, missingLinks: 2, planned: 38, pending: 0, links: 36 },
    Object.assign({ verified: true, dataAsOf: nowIso() }, over || {}));

  // E1 采集件日期不是当日
  {
    const root = makeRoot('e1', reportOf([{ name: '夹鼎', social: social(20, 5) }]),
      { longding: one({ date: '2099-01-14' }) });
    const j = runDash(root, ['--json']);
    let model = null; try { model = JSON.parse(j.stdout); } catch (_) { /* 断言会红 */ }
    const integ = (model && model.integrity) || [];
    assert('日期不符 ⇒ 完整性报「采集件日期 … ≠」',
      integ.some((x) => x.includes('采集件日期') && x.includes('2099-01-14')), integ);
    const v = runDash(root, ['--verify']);
    assert('--verify 退 1 且输出含日期不符',
      v.code === 1 && v.stdout.includes('采集件日期'), { code: v.code, tail: v.stdout.slice(-400) });
    assert('--verify 结论把完整性项计入 FAIL',
      /完整性\s*[1-9]\d*\s*项/.test(v.stdout), (v.stdout.match(/结论：.*/) || [])[0]);
  }

  // E2 verified=false（镜像/回退件）
  {
    const root = makeRoot('e2', reportOf([{ name: '夹鼎', social: social(20, 5) }]),
      { longding: one({ verified: false }) });
    const j = runDash(root, ['--json']);
    let model = null; try { model = JSON.parse(j.stdout); } catch (_) { /* 断言会红 */ }
    const integ = (model && model.integrity) || [];
    assert('verified=false ⇒ 完整性报「未核实」',
      integ.some((x) => x.includes('未核实')), integ);
  }

  // E3 同日快照但已超龄
  {
    const root = makeRoot('e3', reportOf([{ name: '夹鼎', social: social(20, 5) }]),
      { longding: one({ dataAsOf: staleIso() }) });
    const j = runDash(root, ['--json']);
    let model = null; try { model = JSON.parse(j.stdout); } catch (_) { /* 断言会红 */ }
    const integ = (model && model.integrity) || [];
    assert('快照 19 小时未更新 ⇒ 完整性报「未更新」',
      integ.some((x) => x.includes('未更新')), integ);
  }

  // E4 新鲜且已核实 ⇒ 不许出现任何新鲜度告警（防误报把正常早报拦下）
  {
    const root = makeRoot('e4', reportOf([{ name: '夹鼎', social: social(20, 5) }]),
      { longding: one({}) });
    const j = runDash(root, ['--json']);
    let model = null; try { model = JSON.parse(j.stdout); } catch (_) { /* 断言会红 */ }
    const integ = (model && model.integrity) || [];
    const bad = integ.filter((x) => /采集件日期|未核实|dataAsOf|未更新/.test(x));
    assert('新鲜快照不产生新鲜度告警', bad.length === 0, bad);
  }
}

// ── 夹具 F：客户机批次回执去重（1211） ──────────────────────────────────
// 同一批次会先 PARTIAL 5/8、后来 COMPLETE 8/8；旧 plannedFromAlerts 把两行相加，
// 示例企业D远程卡片因此显示 planned 46、待补 7。这里用两条告警逼出「按批次取最大」。
console.log('\n[F] 客户机批次回执：同批次 PARTIAL+COMPLETE 不重复计计划');
{
  const returnRoot = path.join(TMP, 'return');
  const dir = path.join(returnRoot, 'longding');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'opencode_channel_alerts.log'),
    `${D} 07:51:16 PARTIAL batch=ld-2099-sh ent=夹鼎 done=5/8 note=缺服务号2篇\n` +
    `${D} 09:47:00 COMPLETE batch=ld-2099-sh ent=夹鼎 done=8/8 note=补进草稿箱\n`, 'utf8');
  const board = path.join(WS, 'publish-pipeline', 'scripts', 'board_daily.js');
  const code = `const b=require(${JSON.stringify(board)});console.log(JSON.stringify(b.plannedFromAlerts('longding',${JSON.stringify(D)})));`;
  const r = spawnSync(NODE, ['-e', code], {
    cwd: WS, encoding: 'utf8', timeout: 60000, windowsHide: true,
    env: Object.assign({}, process.env, { WB_RETURN_ROOT: returnRoot })
  });
  let j = null; try { j = JSON.parse(r.stdout); } catch (_) { /* 断言会红 */ }
  const b = j && j.byEnt && j.byEnt['夹鼎'];
  assert('同批次两行只算 8 篇计划（不是 5+8=13）', b && b.planned === 8, b);
  assert('同批次取最大 done=8', b && b.done === 8, b);
  assert('批次列表只留一条', b && b.batches.length === 1, b && b.batches);
}

// ── 夹具 G：创作台账同篇去重 + 六家来源补齐（1211） ─────────────────────
// 示例企业E同一篇先落文档根、后归位并重建批次，旧读法把同一篇算两次；04 又只列了
// 有 content-ledger 的三家。这里用一行重复稿 + 五家客户行逼出「同篇只算一次、
// 六家全列、客户机/官网/媒体按各自来源另列」。
console.log('\n[G] 创作台账：同篇去重 + 六家来源补齐');
{
  const { buildCreationRows } = require(path.join(__dirname, 'day_dashboard.js'));
  const ledger = [
    { customer: '示例企业E', platform: 'shunqi', source_file: '示例企业E-1.md', title: 'A', warn_count: 0 },
    { customer: '示例企业E', platform: 'shunqi', source_file: '2026-12/示例企业E-1.md', title: 'A（修订）', warn_count: 1 },
    { customer: '示例企业E', platform: 'baijiahao', source_file: '示例企业E-2.md', title: 'B', warn_count: 0 },
    { customer: '示例企业C', platform: 'shunqi', source_file: '示例企业C-1.md', title: 'C', warn_count: 0 },
    { customer: '示例企业A', platform: 'weixin', source_file: '示例企业A-1.md', title: 'D', warn_count: 0 },
  ];
  const customers = [
    { enterprise: '示例企业E', merge: null, lanes: [] },
    { enterprise: '示例企业C', merge: null, lanes: [] },
    { enterprise: '示例企业A', merge: { remoteDone: 210, remotePlats: ['shunqi'], machineLabels: '示例企业A机' }, lanes: [] },
    { enterprise: '示例企业D', merge: { remoteDone: 38, remotePlats: ['shunqi', 'sohu'], machineLabels: '示例企业D机' }, lanes: [] },
    { enterprise: '示例企业F', merge: null, lanes: [{ key: 'website', planned: 4, label: '官网（篇）' }, { key: 'media', planned: 5, label: 'GEO 媒体（单）' }] },
    { enterprise: '示例企业B', merge: null, lanes: [{ key: 'media', planned: 40, label: 'GEO 媒体（条）' }] },
  ];
  const c = buildCreationRows(ledger, customers);
  const byName = Object.fromEntries(c.rows.map((r) => [r.name, r]));
  assert('同篇（挪目录+改稿）只算一次：示例企业E 2 篇', byName['示例企业E'].count === 2, byName['示例企业E']);
  assert('原始行数保留 5 行', c.rawCount === 5, c.rawCount);
  assert('门禁提醒按同篇计 1', byName['示例企业E'].warn === 1, byName['示例企业E']);
  assert('结构化台账合计 4 篇', c.count === 4, c.count);
  assert('六家全列且顺序跟 01 一致', c.rows.map((r) => r.name).join(',') === '示例企业E,示例企业C,示例企业A,示例企业D,示例企业F,示例企业B', c.rows.map((r) => r.name));
  assert('示例企业A = 结构化 1 + 客户机 210 条', byName['示例企业A'].count === 1 && byName['示例企业A'].otherText.includes('210'), byName['示例企业A']);
  assert('示例企业F = 官网 4 篇 + GEO 媒体 5 单', byName['示例企业F'].otherText.includes('官网 4 篇') && byName['示例企业F'].otherText.includes('GEO 媒体 5 单'), byName['示例企业F']);
  assert('示例企业B = GEO 媒体 40 条', byName['示例企业B'].otherText.includes('GEO 媒体 40 条'), byName['示例企业B']);
  assert('没有结构化台账的客户也有一行（不是被漏掉）', byName['示例企业D'] && byName['示例企业D'].count === 0, byName['示例企业D']);
}

// ── 夹具 H：草稿按完成计，不再写成「草稿未发」异常（1211 口径） ──────────
console.log('\n[H] 草稿按完成计');
{
  const root = makeRoot('h', reportOf([{ name: '夹稿', social: social(2, 2, { draft: 2, noLink: 1 }) }]), {});
  const h = runDash(root, []);
  assert('HTML：草稿写明「按完成计，群发为人工动作」', h.html.includes('草稿 2（按完成计，群发为人工动作'), (h.html.match(/草稿[^<]{0,80}/g) || []).slice(0, 3));
  assert('HTML：不再出现「草稿未发」', !h.html.includes('草稿未发'));
  assert('HTML：今日异常只数失败与缺链', h.html.includes('今日异常：</b>失败 0 · 缺链 1'), (h.html.match(/今日异常[^<]{0,80}/g) || []));
}

// ── 夹具 I：停发日（周末／跳过日）不再把「当日无台账」当数据故障（1214） ────
// 为什么要有（1212/1213 实测的静默失效）：05:00 班次周末不排，而当时产 daily-watch 的看护任务只注册
// 周一至周五 ⇒ 停发日没有 content-ledger 与 daily-watch。旧完整性门把这两件缺失判成故障，
// 08:40 流水线于是只发「数据不完整 · 早报未生成」告警，当日真有动作的示例企业B 40 单一次都没报出去。
// 这里把三条钉死：停发日走简版并通过；排班日缺件照旧判红；跳过日台账（scope=all）同样算停发日。
console.log('\n[I] 停发日：当日无台账＝正常，早报走简版');
{
  const plan = { schema: 1, profiles: { daily: { weekdays: ALL_WEEKDAYS.filter((x) => x !== WD) } }, sections: [] };
  const root = makeRoot('i',
    reportOf([
      { name: '示例企业B', social: social(null, null) },      // 示例企业B不发自媒体批次
      { name: '示例企业A', social: social(null, null) },          // 停发日：无计划、无完成
    ]),
    { yunyi: status('yunyi', [{ name: '示例企业A1', done: 0, planned: 120, pending: 120, platforms: { shunqi: 0 } }], { done: 0, planned: 120, pending: 120, links: 0 }, { dataAsOf: `${D}T21:00:00+08:00` }) });
  addFiles(root, {
    'publish-pipeline/progress.json': '{}',
    'publish-pipeline/cron/daily-plan.json': plan,
    '产物库/文档/示例企业B/2099-01/示例企业B-媒体发布映射-20990115.md':
      '# 示例企业B 媒体发布映射 20990115\n\n合计 40 单；已发布 5、发布中 0、已受理 5、待处理 35、已拒稿 0\n',
  });
  const j = runDash(root, ['--json']);
  assert('退码 0（夹具能出图）', j.code === 0, { code: j.code, err: j.stderr.slice(-300) });
  let model = null; try { model = JSON.parse(j.stdout); } catch (_) { /* 下面断言会红 */ }
  assert('--json：restDay.active＝true 且理由含「不在排班日」',
    model && model.restDay && model.restDay.active === true && /不在排班日/.test(model.restDay.reasons.join('')),
    model && model.restDay);
  assert('--json：创作台账／每日体检不再进 integrity',
    model && !(model.integrity || []).some((x) => /content-ledger|daily-watch/.test(x)), model && model.integrity);
  assert('--json：两件当日无件落进 restNotes 留痕',
    model && (model.restNotes || []).filter((x) => /content-ledger|daily-watch/.test(x)).length === 2 && /属正常/.test(model.restNotes.join('')), model && model.restNotes);
  assert('--json：示例企业D机未上报也按停发日留痕（不判数据故障）',
    model && (model.restNotes || []).some((x) => /示例企业D机采集文件.*当日无/.test(x)) &&
      !(model.integrity || []).some((x) => /示例企业D机采集文件.*不存在/.test(x)), model && model.integrity);
  assert('--json：总体＝停发日（仅独立任务），不再报数据不完整',
    model && model.overall.label === '停发日（仅独立任务）' && model.overall.level === 'ok',
    model && { level: model.overall.level, label: model.overall.label, reasons: model.overall.reasons });
  const v = runDash(root, ['--verify']);
  assert('--verify：停发日对账通过（退码 0，不再只发告警）', v.code === 0, { code: v.code, tail: (v.stdout || '').slice(-400) });
  assert('--verify：结论里说明 ledger 当日无（停发日）', /停发日/.test(v.stdout || ''), (v.stdout || '').split(/\r?\n/).slice(-6));
  const h = runDash(root, []);
  assert('HTML：出现停发日留痕块', h.html.includes('当日停发（周末／跳过日）'), (h.html.match(/停发日[^<]{0,60}/g) || []).slice(0, 3));
  assert('HTML：客户机 0/210 仍按行内标签显示（停发日不是没数）',
    /顺企 0\/120（示例企业A机）/.test(h.html), (h.html.match(/cust-tags">[^<]*/g) || []).slice(0, 6));
  const brief = cron.buildMorningMessageFor(model);
  assert('早报：停发日走简版标题', brief.startsWith('# 发布早报 · 停发日简版（2099-01-15'), brief.split('\n')[0]);
  assert('早报：只列当日有动作的示例企业B（建单 40/40）',
    brief.includes('- 示例企业B：GEO 媒体（条） 建单 40/40') && brief.includes('当日有动作的客户 1 家'),
    brief.split('\n').filter((l) => l.startsWith('- ')));
  assert('早报：其余客户合成一行、不计缺口',
    brief.includes('其余 1 家（示例企业A）：当日无班次，不计缺口。'), brief.split('\n'));
  assert('早报：不再出现工作日的主指标行', !brief.includes('主指标（有计划的'), brief.split('\n'));
  assert('早报：客户机一行带计划（0/120），没跑与没数分得开',
    /示例企业A机 0\/120/.test(brief) && /停发日不跑，计划照旧/.test(brief), brief.split('\n'));
  // 停发日仍可能因别的真故障出告警：留痕句不能被列成「缺失 / 不一致项」
  const alert = cron.buildAlertMessage(D, {
    code: 1,
    stdout: '结论：FAIL\n\n停发日（周末／跳过日，当日无件不计数据故障）：\n- 当日不在排班日（夹具）\n- 创作台账 当日无（属正常）\n\n数据完整性检查：\n- 示例企业A机采集件生成已 9 小时\n'
  }, model);
  assert('告警：停发日仍会说明当日停发（不用重新诊断）', alert.includes('当日为停发日（'), alert.split('\n').slice(0, 4));
  assert('告警：停发日留痕不混进缺失项清单',
    !/^- 当日不在排班日/m.test(alert) && !/^- 创作台账 当日无/m.test(alert), alert.split('\n'));
  assert('告警：真故障（采集件超龄）照旧列进缺失项', /^- 示例企业A机采集件生成已 9 小时/m.test(alert), alert.split('\n'));

  // 看护任务 1214 起周末也跑 ⇒ 停发日也有 daily-watch，里面每节都是 skipped：
  // 这些必须落「按计划声明跳过」，不能刷成卡点清单（否则周末看板 20 行全是假缺口）。
  const root3 = makeRoot('i3',
    reportOf([
      { name: '示例企业B', social: social(null, null) },
      { name: '示例企业A', social: social(null, null) },
    ]), {});
  addFiles(root3, {
    'publish-pipeline/progress.json': '{}',
    'publish-pipeline/cron/daily-plan.json': {
      schema: 1,
      profiles: { daily: { weekdays: ALL_WEEKDAYS.filter((x) => x !== WD) } },
      sections: [{ id: 'yunyi.create', client: '示例企业A', title: '示例企业A自媒体 17 篇创作' }],
    },
    'publish-pipeline/out/daily-watch-20990115.json': {
      schema: 1, date: D, mode: 'morning', status: 'OK', checkedAt: `${D}T08:30:00+08:00`,
      frozen: true, reds: [], warns: [], notes: ['周末停发（daily-plan weekdays）'],
      sections: [{ id: 'yunyi.create', client: '示例企业A', status: 'skipped', evidence: 0, min: 17 }]
    },
    '产物库/文档/示例企业B/2099-01/示例企业B-媒体发布映射-20990115.md':
      '# 示例企业B 媒体发布映射 20990115\n\n合计 40 单；已发布 5、发布中 0、已受理 5、待处理 35、已拒稿 0\n',
  });
  const j3 = runDash(root3, ['--json']);
  let m3 = null; try { m3 = JSON.parse(j3.stdout); } catch (_) { /* 下面断言会红 */ }
  assert('停发日有体检件时：restNotes 只剩创作台账与客户机两项',
    m3 && (m3.restNotes || []).filter((x) => /daily-watch/.test(x)).length === 0, m3 && m3.restNotes);
  assert('停发日：skipped 节次不再刷成卡点', m3 && (m3.blockers || []).length === 0, m3 && m3.blockers);
  assert('停发日：skipped 节次落「按计划声明跳过」',
    m3 && (m3.watch.skipped || []).some((x) => /停发日按计划跳过/.test(x.note || '')), m3 && m3.watch.skipped);
  const h3 = runDash(root3, []);
  assert('HTML：停发日跳过留痕出现在页面', h3.html.includes('停发日按计划跳过'), (h3.html.match(/另有 \d+ 项[^<]*/g) || []).slice(0, 2));
  assert('早报：周末有体检件也照样只报示例企业B、卡点为无',
    cron.buildMorningMessageFor(m3).includes('卡点：无') && cron.buildMorningMessageFor(m3).includes('- 示例企业B：GEO 媒体（条） 建单 40/40'),
    cron.buildMorningMessageFor(m3).split('\n'));

  // 跳过日台账（排班日但 scope=all 停了）＝同样算停发日
  const root2 = makeRoot('i2',
    reportOf([{ name: '示例企业B', social: social(null, null) }]), {});
  addFiles(root2, {
    'publish-pipeline/progress.json': '{}',
    'publish-pipeline/cron/daily-plan.json': { schema: 1, profiles: { daily: { weekdays: [WD] } }, sections: [] },
    'publish-pipeline/skip-days.json': { skips: [{ date: D, scope: 'all', reason: '夹具：临时停发一天' }] },
  });
  const j2 = runDash(root2, ['--json']);
  let m2 = null; try { m2 = JSON.parse(j2.stdout); } catch (_) { /* 下面断言会红 */ }
  assert('跳过日（scope=all）同样判停发日', m2 && m2.restDay.active === true && /跳过日登记/.test(m2.restDay.reasons.join('')),
    m2 && m2.restDay);
  assert('跳过日理由带上台账里写的原因', m2 && /夹具：临时停发一天/.test(m2.restDay.reasons.join('')), m2 && m2.restDay.reasons);
}

// ── 夹具 J：排班日照旧把「当日无台账」判红（I 的反面，防把门放宽成常态） ──────
console.log('\n[J] 排班日：当日无台账照旧是数据故障');
{
  const root = makeRoot('j', reportOf([{ name: '示例企业B', social: social(null, null) }]), {});
  addFiles(root, {
    'publish-pipeline/progress.json': '{}',
    'publish-pipeline/cron/daily-plan.json': { schema: 1, profiles: { daily: { weekdays: ALL_WEEKDAYS } }, sections: [] },
  });
  const j = runDash(root, ['--json']);
  let model = null; try { model = JSON.parse(j.stdout); } catch (_) { /* 下面断言会红 */ }
  assert('--json：排班日 restDay.active＝false', model && model.restDay && model.restDay.active === false, model && model.restDay);
  assert('--json：两件缺失仍进 integrity', model && (model.integrity || []).filter((x) => /content-ledger|daily-watch/.test(x)).length === 2,
    model && model.integrity);
  const v = runDash(root, ['--verify']);
  assert('--verify：排班日退码 1（停发日豁免没有外溢）', v.code === 1, { code: v.code, tail: (v.stdout || '').slice(-300) });
  const brief = cron.buildMorningMessageFor(model);
  assert('早报：排班日仍走全量模板', brief.startsWith('# 发布早报 · 数据截至 08:40'), brief.split('\n')[0]);
}

// ── 夹具 K：01 区行内显示客户机那条线（示例企业A机顺企网 210 条，1214） ────────────
// 为什么要有：客户机数据以前只写进展开后的「多来源合并」一句，收起时 01 区只看得到公司机 12/17，
// 用户当天就看不出「示例企业A机 210 条已经发完」。行内补标签，但完成/计划列的口径不许动。
console.log('\n[K] 01 区行内标签：顺企 210/210（示例企业A机）');
{
  const yunyi = status('yunyi', [
    { name: '示例企业A1', done: 120, planned: 120, platforms: { shunqi: 120 } },
    { name: '示例企业A3', done: 60, planned: 60, platforms: { shunqi: 60 } },
    { name: '示例企业A', done: 30, planned: 30, platforms: { shunqi: 30 } },
  ], { done: 210, planned: 210, pending: 0, links: 210 }, { dataAsOf: `${D}T21:00:00+08:00` });
  const longding = status('longding', [
    { name: '示例企业D', done: 8, planned: 38, platforms: { shunqi: 8 } },
  ], { done: 8, planned: 38, pending: 30, links: 8 }, { dataAsOf: `${D}T21:00:00+08:00` });
  const root = makeRoot('k',
    reportOf([
      { name: '示例企业A', social: social(17, 12, {
        failed: 5, byPlatform: { weixin: { planned: 17, done: 12, failed: 5, missing: 0, runBy: 'company' } } }) },
      { name: '示例企业D', social: social(38, 8, {
        missing: 30, byPlatform: { shunqi: { planned: 38, done: 8, failed: 0, missing: 30, runBy: 'client' } } }) },
    ]),
    { yunyi, longding });
  const j = runDash(root, ['--json']);
  assert('退码 0（夹具能出图）', j.code === 0, { code: j.code, err: j.stderr.slice(-300) });
  let model = null; try { model = JSON.parse(j.stdout); } catch (_) { /* 下面断言会红 */ }
  const byName = Object.fromEntries(((model || {}).customers || []).map((c) => [c.enterprise, c]));
  assert('--json：示例企业A merge.kind＝sum，顺企网 done/planned 都取到 210',
    byName['示例企业A'] && byName['示例企业A'].merge.kind === 'sum'
      && byName['示例企业A'].merge.byPlatform.shunqi.done === 210
      && byName['示例企业A'].merge.byPlatform.shunqi.planned === 210,
    byName['示例企业A'] && byName['示例企业A'].merge);
  assert('--json：示例企业D是同一工作流（kind＝parallel），不补行内标签',
    byName['示例企业D'] && byName['示例企业D'].merge.kind === 'parallel', byName['示例企业D'] && byName['示例企业D'].merge);
  const h = runDash(root, []);
  const tagLines = (h.html.match(/cust-tags">[^<]*/g) || []);
  assert('HTML：示例企业A行内出现「顺企 210/210（示例企业A机）」',
    tagLines.some((l) => /顺企 210\/210（示例企业A机）/.test(l)), tagLines);
  assert('HTML：完成/计划列口径没动（仍是公司机 12/17）',
    h.html.includes('12<span class="slash">/</span>17'), (h.html.match(/\d+<span class="slash">\/<\/span>\d+/g) || []).slice(0, 6));
  assert('HTML：示例企业D不被补成行内标签（不重复计活）', !/（示例企业D机）/.test(tagLines.join('|')), tagLines);
  assert('HTML：展开明细的合并句同样带上计划（210/210）',
    /自媒体 12（公司机）\+ 顺企 210\/210（示例企业A机）= 222 条/.test(h.html),
    (h.html.match(/自媒体 [^<]*条/g) || []).slice(0, 3));
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}  day_dashboard 远程卡片口径：${pass} 通过 / ${fail} 失败`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* 临时树清不掉不影响结论 */ }
process.exit(fail === 0 ? 0 : 1);
