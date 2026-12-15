#!/usr/bin/env node
/**
 * skip_days.js —— 定时任务的「跳过日台账」：某天不想跑，就写进这张表，任务开头会读它。
 *
 * 为什么不用平台的开关：ZCode 的 automation 有 `enabled` 字段、但 **CronUpdate 工具没有这个参数**
 * （agent 侧关不了、也开不回来），而 cron 表达不了「除了 9 月 17 日」这种例外。
 * 而「停一天、第二天自动接着跑」要求第二天的恢复是**自动的**——把开关交给平台就得有人记得开回来。
 * 所以改用「任务自己读台账」：任务照常每天被触发，读到今天是跳过日就**什么都不做**，
 * 断点（progress.json / 批次台账 / website_progress.json）保持原样，第二天自然续上。
 *
 * 用法（一律 runtime\node\node.exe publish-pipeline\scripts\skip_days.js …）：
 *   check [YYYY-MM-DD] [--scope all|<企业名>] [--task create|publish]  查这一天是否跳过（默认今天，按**本机日期**）
 *                                          未跳过 → 退出码 0；命中（all 或同名 scope）→ 退出码 1 并打印 SKIP
 *                                          ⚠ 不带 --scope 时「当天有任何记录」就退 1（06:00 整份语义，不变）
 *   add <日期|起..止> [--scope all|<企业名>] [--task all|create|publish] [--reason "…"]
 *   remove <日期>                          移除该日期的所有跳过记录
 *   list                                   列出全部（顺带报告已过期条数与可选 scope）
 *   --selftest                             正反自测（用临时台账，不动真台账）
 *
 * scope：all=整份任务都停；<企业名>=只停这家各节（其余企业照跑）。
 *   ⚠ **企业名从注册表现算**（`auth-manager/enterprises.json` 的 list）——加第 3 家企业不必改本文件。
 *     旧短名 `example_a`/`example_b` 仍可写（06:00 定时任务 prompt 与口径册里用的就是它们，
 *     且老台账行可能就是这个值）；它们原样存、原样打印，不做改写，新企业一律用注册表里的企业名。
 * task：只停某个班。缺省/`all`＝所有班都停；`create`＝只停创作班；`publish`＝只停发布班。
 *   用途：发布停、创作照跑（周末备稿）。老台账没有 task 字段＝all，行为不变。
 * 台账文件：publish-pipeline/skip-days.json（进整体包；属运行状态类的小配置，随包走无害）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DEFAULT_LEDGER = path.join(ROOT, 'publish-pipeline', 'skip-days.json');
const ENT_FILE = path.join(ROOT, 'publish-pipeline', 'auth-manager', 'enterprises.json');
const LEGACY_SCOPES = ['yunyi', 'chunzi'];
const TASKS = ['all', 'create', 'publish'];

/** 企业名单的**唯一来源**＝注册表（与 auth-manager/ports.js 读的是同一个文件）。读不出即报错，不静默降级。 */
function enterpriseList() {
  try {
    const e = JSON.parse(fs.readFileSync(ENT_FILE, 'utf8'));
    return Array.isArray(e.list) ? e.list : [];
  } catch (err) {
    throw new Error('读不出企业注册表 ' + ENT_FILE + '：' + err.message + '（scope 的企业名从它取，读不出就没法判合规）');
  }
}
/** 可选 scope：整份 + 全部在册企业 + 两个旧短名 */
function scopes() { return ['all', ...enterpriseList(), ...LEGACY_SCOPES]; }

const out = (s) => { try { console.log(s); } catch { console.log(String(s)); } };

function localToday(d = new Date()) {
  // ⚠ 必须是本机日期：toISOString() 是 UTC，本机 07:00 时它还停在前一天
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const okDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  // 1029：`new Date('2026-02-30T00:00:00')` 会被 JS 规范化成 03-02，旧判据直接放行，
  // 于是台账里写进一个永远不会匹配真实日期的条目（"设了跳过但当天照跑"）。
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
};

function load(p) {
  if (!fs.existsSync(p)) return { _note: '定时任务跳过日台账：任务开头跑 skip_days.js check，命中就整节不做（断点保持原样，次日自动续）。scope: all（整份） 或 <企业名>（只停这家）；企业名从 auth-manager/enterprises.json 的 list 取', skips: [] };
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!Array.isArray(j.skips)) throw new Error('台账格式不对：缺 skips 数组 -> ' + p);
  return j;
}
function save(p, j) {
  j.skips.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  j.updatedAt = new Date().toLocaleString('zh-CN');
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(j, null, 1), 'utf8');
  fs.renameSync(tmp, p);   // 同卷原子改名，避免写到一半被读到半截 JSON
}
function expand(spec) {
  const m = spec.match(/^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/);
  if (!m) return [spec];
  const [a, b] = [m[1], m[2]];
  if (!okDate(a) || !okDate(b)) throw new Error('区间端点日期不合法：' + spec);
  if (a > b) throw new Error('区间起点晚于终点：' + spec);
  const days = [];
  for (let d = new Date(a + 'T00:00:00'); ; d.setDate(d.getDate() + 1)) {
    const s = localToday(d);
    if (s > b) break;
    days.push(s);
    if (days.length > 400) throw new Error('区间过长（>400 天），像是写错了：' + spec);
  }
  if (!days.length) throw new Error('区间展开为空：' + spec);
  return days;
}

function cmdCheck(ledger, date, scope, task) {
  const j = load(ledger);
  const all = j.skips.filter((s) => s.date === date);
  // 1029 G1：带 --scope 时只认 all 或同名 scope。旧实现「当天有任何记录就退 1」，
  // `--scope 示例企业A` 会把整份 06:00 任务（含示例企业B、示例企业D）一起停掉。
  // 1120：带 --task 时只认缺省/all/同名 task（发布停、创作照跑）。
  const taskHits = task && task !== 'all'
    ? all.filter((s) => !s.task || s.task === 'all' || s.task === task)
    : all;
  const hits = scope ? taskHits.filter((s) => s.scope === 'all' || s.scope === scope) : taskHits;
  if (!hits.length) {
    const others = all.filter((s) => !hits.includes(s));
    const why = others.length
      ? `（当天有其它 scope/task 的跳过：${others.map((s) => s.scope + (s.task && s.task !== 'all' ? '/' + s.task : '')).join('、')}；与本 scope/task 无关）`
      : '（无跳过记录，照常执行）';
    const taskTag = task && task !== 'all' ? ' task=' + task : '';
    out(`NOT_SKIPPED ${date}${scope ? ' scope=' + scope : ''}${taskTag}${why}`);
    return 0;
  }
  for (const h of hits) out(`SKIP date=${h.date} scope=${h.scope} reason=${h.reason || '(未写原因)'}`);
  out(`→ ${date} 按跳过日台账暂停（scope 见上）：**不要做被停的各节，也不要点断点/台账**，汇报里写明原因即可。`);
  out('  scope=all＝整份任务到此结束；scope=<企业名>＝只停这家各节，其余企业照跑。');
  return 1;
}

function cmdAdd(ledger, spec, scope, reason, task) {
  // scope 校验放在这里（不是只在 main 里）：调用方绕过 CLI 也拦得住，selftest 才验得到真行为
  if (!scopes().includes(scope)) throw new Error('scope 只能是 ' + scopes().join('|') + '，收到 ' + scope);
  const tk = task || 'all';
  if (!TASKS.includes(tk)) throw new Error('task 只能是 ' + TASKS.join('|') + '，收到 ' + tk);
  const j = load(ledger);
  const days = expand(spec);
  for (const d of days) {
    if (!okDate(d)) throw new Error('日期不合法：' + d);
    j.skips = j.skips.filter((s) => !(s.date === d && s.scope === scope && (s.task || 'all') === tk));
    j.skips.push({ date: d, scope, task: tk, reason: reason || '', addedAt: new Date().toLocaleString('zh-CN') });
    out(`已加入跳过日：${d}  scope=${scope}  task=${tk}${reason ? '  reason=' + reason : ''}`);
  }
  save(ledger, j);
  // 1120：全停是缺省值，但最常见的事故是「只想停发布、忘了写 --task publish」，
  // 结果周末把创作班也停了（备稿窗口白丢）。不改变行为，只把代价说在当场。
  const hint = skipHint(tk);
  if (hint && !process.env.SKIP_DAYS_QUIET) out('  ' + hint);
  return 0;
}
// 提示文案单独成函数，自测才能断言它真的会为 all 出现、为 publish 不出现
// （写在 cmdAdd 里就只能靠人读输出，等于没验）。
function skipHint(task) {
  return task === 'all'
    ? '提示：task=all 同时停创作班与发布班；只停发布加 --task publish，只停创作加 --task create。'
    : '';
}
function cmdRemove(ledger, date) {
  const j = load(ledger);
  const n = j.skips.length;
  j.skips = j.skips.filter((s) => s.date !== date);
  save(ledger, j);
  out(`已移除 ${date} 的跳过记录 ${n - j.skips.length} 条`);
  return 0;
}
function cmdList(ledger) {
  const j = load(ledger);
  const today = localToday();
  out('台账 = ' + ledger);
  out('可选 scope = ' + scopes().join(' | ') + '（企业名现取自 auth-manager/enterprises.json 的 list）');
  if (!j.skips.length) { out('（空：没有任何跳过日）'); return 0; }
  for (const s of j.skips) {
    const tag = s.date < today ? '过期' : s.date === today ? '★今天' : '将来';
    out(`  [${tag}] ${s.date}  scope=${s.scope}${s.task ? '  task=' + s.task : ''}  ${s.reason || ''}`);
  }
  const expired = j.skips.filter((s) => s.date < today).length;
  out(`共 ${j.skips.length} 条（其中已过期 ${expired} 条；过期项不会自动删除，需要时 remove）`);
  return 0;
}

function selftest() {
  const os = require('os');
  const tmp = path.join(os.tmpdir(), 'skip_days_' + Date.now() + '.json');
  let pass = 0, total = 0;
  const chk = (name, cond) => { total++; if (cond) { pass++; out('  ✅ ' + name); } else out('  ❌ ' + name); };

  const today = localToday();
  const tomorrow = localToday(new Date(Date.now() + 86400000));
  chk('今天日期是 YYYY-MM-DD 且非 UTC（与本地一致）', okDate(today) && today === localToday());
  chk('空台账：check 返回 0（不跳过）', cmdCheck(tmp, today) === 0);
  cmdAdd(tmp, tomorrow, 'all', '测试');
  chk('加入明天后：check 明天 = 1（跳过）', cmdCheck(tmp, tomorrow) === 1);
  chk('加入明天 all 后：按 scope 查明天仍 = 1（all 覆盖各家）', cmdCheck(tmp, tomorrow, enterpriseList()[0]) === 1);
  chk('加入明天 all 后：check 今天仍 = 0', cmdCheck(tmp, today) === 0);
  cmdAdd(tmp, `${today}..${tomorrow}`, 'yunyi', '区间测试');
  chk('区间写法展开正确（今天有 example_a 记录）', load(tmp).skips.some((s) => s.date === today && s.scope === 'yunyi'));
  // 1029 G1：具名 scope 只停这一家，不能把整份任务停掉。
  const entA = enterpriseList()[0];
  cmdAdd(tmp, today, entA, '只停一家');
  chk('具名 scope 命中：同 scope check = 1', cmdCheck(tmp, today, entA) === 1);
  chk('具名 scope 不误停别家：另一企业 check = 0', cmdCheck(tmp, today, enterpriseList()[1]) === 0);
  chk('具名 scope 不误停整份：不带 --scope 的 check 仍 = 1（当天仍有记录）', cmdCheck(tmp, today) === 1);
  let threw = false;
  try { cmdAdd(tmp, '2026-02-30', 'all'); } catch { threw = true; }
  chk('不存在的日历日期被拦（2026-02-30）', threw);
  threw = false;
  try { cmdAdd(tmp, '2026/09/17', 'all'); } catch { threw = true; }
  chk('非法日期被拦', threw);
  threw = false;
  try { cmdAdd(tmp, '2026-09-20..2026-09-19', 'all'); } catch { threw = true; }
  chk('区间倒置被拦', threw);
  cmdAdd(tmp, tomorrow, 'all', '覆盖测试');
  const dup = load(tmp).skips.filter((s) => s.date === tomorrow && s.scope === 'all');
  chk('同日同 scope 覆盖（不产生重复行）', dup.length === 1 && dup[0].reason === '覆盖测试');
  cmdRemove(tmp, tomorrow);
  chk('remove 后明天不再跳过', cmdCheck(tmp, tomorrow) === 0);
  // scope 域：企业名必须**从注册表现算**（否则加第 3 家企业就得改这个脚本，正是本次要消掉的毛病）
  const ents = enterpriseList();
  chk('企业注册表读得出企业名单（≥2 家）', ents.length >= 2);
  chk('可选 scope 含「all」与注册表里每一家企业', ['all', ...ents].every((s) => scopes().includes(s)));
  chk('注册表里的企业名可直接 add（第 3 家不必改脚本）',
    cmdAdd(tmp, today, ents[ents.length - 1], '新企业名测试') === 0
    && load(tmp).skips.some((s) => s.date === today && s.scope === ents[ents.length - 1]));
  chk('旧短名 example_a/example_b 仍可写（旧 prompt 与老台账要能用）',
    cmdAdd(tmp, today, 'yunyi', '旧短名测试') === 0
    && load(tmp).skips.some((s) => s.date === today && s.scope === 'yunyi'));
  threw = false;
  try { cmdAdd(tmp, tomorrow, '不存在的企业', '非法 scope'); } catch { threw = true; }
  chk('未登记的企业名被拦', threw);
  // 1120：task 维度——发布停、创作照跑
  const dayAfter = localToday(new Date(Date.now() + 2 * 86400000));
  cmdAdd(tmp, dayAfter, 'all', '只停发布', 'publish');
  chk('task=publish 命中发布班', cmdCheck(tmp, dayAfter, null, 'publish') === 1);
  chk('task=publish 不停创作班', cmdCheck(tmp, dayAfter, null, 'create') === 0);
  cmdAdd(tmp, dayAfter, 'all', '只停创作', 'create');
  chk('同日可并存 create/publish 两条', load(tmp).skips.filter((s) => s.date === dayAfter && s.scope === 'all').length === 2);
  chk('task=create 命中创作班', cmdCheck(tmp, dayAfter, null, 'create') === 1);
  chk('不带 --task 仍是任一条命中就停（兼容）', cmdCheck(tmp, dayAfter) === 1);
  let threwTask = false;
  try { cmdAdd(tmp, dayAfter, 'all', '非法 task', 'bad'); } catch { threwTask = true; }
  chk('非法 task 被拦', threwTask);
  const legacyDay = localToday(new Date(Date.now() + 3 * 86400000));
  const lj = load(tmp);
  lj.skips.push({ date: legacyDay, scope: 'all', reason: '旧台账无 task' });
  save(tmp, lj);
  chk('旧台账无 task 字段＝所有班都停', cmdCheck(tmp, legacyDay, null, 'create') === 1 && cmdCheck(tmp, legacyDay, null, 'publish') === 1);
  chk('task=all 的提示会点明代价（只停发布要加 --task publish）', skipHint('all').includes('--task publish'));
  chk('task=publish 不弹全停提示', skipHint('publish') === '');
  try { fs.unlinkSync(tmp); } catch {}
  out(`\n自测：${pass}/${total} 通过`);
  return pass === total ? 0 : 1;
}

function main() {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
  if (argv.includes('--selftest')) return selftest();
  const ledger = flag('--ledger') || DEFAULT_LEDGER;
  const cmd = argv[0];
  const pos = argv.slice(1).filter((a) => !a.startsWith('--') && a !== flag('--scope') && a !== flag('--reason') && a !== flag('--ledger') && a !== flag('--task'));

  if (cmd === 'check') {
    const sc = flag('--scope');
    const tk = flag('--task');
    if (sc && !scopes().includes(sc)) throw new Error('--scope 只能是 ' + scopes().join('|') + '，收到 ' + sc);
    if (tk && !TASKS.includes(tk)) throw new Error('--task 只能是 ' + TASKS.join('|') + '，收到 ' + tk);
    return cmdCheck(ledger, pos[0] && okDate(pos[0]) ? pos[0] : localToday(), sc || null, tk || null);
  }
  if (cmd === 'add') {
    if (!pos[0]) throw new Error('用法：add <日期|起..止> [--scope all|<企业名>] [--task all|create|publish] [--reason "…"]');
    return cmdAdd(ledger, pos[0], flag('--scope') || 'all', flag('--reason'), flag('--task') || 'all');
  }
  if (cmd === 'remove') { if (!pos[0]) throw new Error('用法：remove <日期>'); return cmdRemove(ledger, pos[0]); }
  if (cmd === 'list') return cmdList(ledger);
  out('用法：check [日期] [--scope all|<企业名>] [--task create|publish] | add <日期|起..止> [--scope all|<企业名>] [--task all|create|publish] [--reason …] | remove <日期> | list | --selftest');
  return 2;
}

// 1026：原来文件末尾无条件 process.exit(main()) ⇒ 任何脚本 require 它就先跑一遍 CLI。
// 交付底账要复用「哪天哪个 scope 被停」这一份判据（不再抄第二份），所以改成只在直接执行时跑。
if (require.main === module) {
  try {
    process.exit(main());
  } catch (e) {
    console.error('❌ ' + e.message);
    process.exit(3);
  }
}

/** 某天对某企业生效的跳过记录（scope=all 覆盖一切；旧短名不猜指哪家，交给调用方报未映射） */
function hitsFor(ledgerPath, date, enterprise, task) {
  const j = load(ledgerPath || DEFAULT_LEDGER);
  const all = (j.skips || []).filter((s) => s.date === date);
  const taskHits = task && task !== 'all'
    ? all.filter((s) => !s.task || s.task === 'all' || s.task === task)
    : all;
  if (!enterprise) return taskHits;
  return taskHits.filter((s) => s.scope === 'all' || s.scope === enterprise);
}

module.exports = { DEFAULT_LEDGER, ENT_FILE, LEGACY_SCOPES, scopes, load, hitsFor, localToday, expand };
