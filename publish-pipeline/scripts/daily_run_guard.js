#!/usr/bin/env node
/**
 * daily_run_guard.js —— 「今天 + 这家客户是不是已经成功跑过了」的台账，防同日重复触发。
 *
 * 为什么需要：06:00 那条任务如果同一天被触发两次（重试 / 手动再跑 / 调度重放），
 * 各节的断点只保护"做到哪一篇"，**保护不了"整份任务已经完成"**——示例企业B那 25 篇会
 * 按批次台账再拿一批 → 重复投放 25 篇且多花约 ¥74（媒体单价合计），而且不会有任何报错。
 *
 * ⚠ 0922 起台账键是 **(日期, 客户)**，不再是裸日期：多客户同日跑批时，旧键会让
 *   「第 1 家 complete ⇒ 第 2 家 check 直接退出码 1」——一家跑完把其余 29 家全挡在门外，
 *   且**不报错**（看上去只是"今天已经跑过了"）。客户名沿用 `auth-manager/enterprises.json`
 *   的 list 里的企业名；整份多客户任务记成 `all`（＝"这批活整份已跑完"）。
 *   兼容：老行没有 customer 字段，首次载入即就地迁成 `all`（并写回台账）。
 *
 * 与 lib/skip_days.js 的分工：
 *   skip_days.js         → 事前声明"某天不跑"（日期是人为指定的）
 *   daily_run_guard.js   → 事后记录"某天已跑完"（日期是任务自己写上的）
 *
 * 用法：
 *   check [日期] [--customer <客户|all>]      今天这家是否已成功跑过（默认本机日期 / all）
 *                                     未跑过 → 退出码 0；已成功跑过 → 退出码 1 并打印 DONE
 *                                     ⚠ `all` 这个查询只被 all 行拦；查具名客户时 all 行**也拦**
 *                                       （整份跑完＝这家自然也跑完了）
 *   mark [日期] --status complete|partial [--customer <客户|all>] [--note "…"]
 *                                      **只在整份任务结束时**记：全绿记 complete，
 *                                      有节失败/跳过记 partial（partial 不会挡住重跑）
 *   remove [日期|today] [--customer <客户>]   撤掉某天的记录（不带 --customer 撤该日全部客户；
 *                                      当天要再跑一次整份时用；日期可写 today/yesterday）
 *   list                                查看台账
 *   --selftest                          正反自测（临时台账，不动真账本）
 *
 * 台账：publish-pipeline/daily-run-log.json
 */
const fs = require('fs');
const path = require('path');
const { withLock } = require('../lib/file-lock');

const ROOT = path.join(__dirname, '..', '..');
const LEDGER = path.join(ROOT, 'publish-pipeline', 'daily-run-log.json');
const STATUSES = ['complete', 'partial'];
// 整份（多客户）任务的客户名。它既是一个可 mark 的取值，也是 check 的默认值。
const ALL = 'all';

const out = (s) => { try { console.log(s); } catch { console.log(String(s)); } };
function localToday(d = new Date()) {
  // ⚠ 必须本机日期：toISOString() 是 UTC，本机 07:00 时它还停在前一天
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const okDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  // 1029 G3：`new Date('2026-02-30T00:00:00')` 会被规范化成 03-02；旧判据只做正则，
  // 于是这种日期能成功落账、却永远拦不住任何真实日期（"已记完成"实际是空操作）。
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
};
const normCustomer = (c) => (c === undefined || c === null || String(c).trim() === '') ? ALL : String(c).trim();
// 「这行拦不拦这次查询」：同客户必拦；all 行（整份跑完）对任何客户都拦。查询 all 时只认 all 行。
const rowBlocks = (row, customer) => row.customer === customer || row.customer === ALL;

function load(p, persist = false) {
  if (!fs.existsSync(p)) return { _note: '每日任务运行台账：整份任务跑完才 mark；complete 表示"这天这家已成功跑过"，同日再触发会被第零步拦下（键＝日期+客户；整份任务记 all）', runs: [] };
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!Array.isArray(j.runs)) throw new Error('台账格式不对：缺 runs 数组 -> ' + p);
  // 键升级：老行（无 customer）就地迁成 all。**迁移必须写回**——否则每次 check 都要重判一遍，
  //   而"老行到底算谁跑的"在内存里没有第二处可查。
  const legacy = j.runs.filter((r) => r.customer === undefined || r.customer === null || r.customer === '');
  if (legacy.length) {
    for (const r of legacy) r.customer = ALL;
    out(`（台账键升级：${legacy.length} 条老行迁到 customer=${ALL}）`);
    if (persist) { try { save(p, j); } catch (e) { out('⚠ 迁移写回失败（只读场景？按内存值继续）：' + e.message); } }
  }
  return j;
}
function save(p, j) {
  j.runs.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : String(a.customer).localeCompare(String(b.customer))));
  j.updatedAt = new Date().toLocaleString('zh-CN');
  // 1102：tmp 带 pid（旧实现固定 `.tmp`，并发时互相踩 tmp、rename 报 ENOENT）；
  // rename 对 Windows 的 EPERM/EBUSY 退避重试。**互斥在调用方**（withLock）——
  // 这只解决「写文件那一下」的竞态，挡不住「读旧版再整段写回」的丢行。
  const tmp = p + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(j, null, 1), 'utf8');
  let last = null;
  for (let i = 0; i < 5; i++) {
    try { fs.renameSync(tmp, p); return; }
    catch (e) {
      last = e;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i === 4) break;
      const buf = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(buf, 0, 0, 20 * (i + 1));
    }
  }
  try { fs.rmSync(tmp, { force: true }); } catch (_) {}
  throw last;
}

function cmdCheck(p, date, customer) {
  // load(p,true) 可能在键升级时写回；这次写也放进锁里，别把并发 mark 刚写的行盖掉。
  const j = withLock(p, () => load(p, true));
  const hit = j.runs.filter((r) => r.date === date && r.status === 'complete' && rowBlocks(r, customer));
  if (!hit.length) {
    const other = j.runs.filter((r) => r.date === date);
    const why = other.length
      ? '（当天有记录但都不拦这次：' + other.map((r) => `${r.customer}=${r.status}`).join('、') + '，仍需继续/可重跑）'
      : '（无记录，照常执行）';
    out(`NOT_DONE ${date} customer=${customer}${why}`);
    return 0;
  }
  const h = hit[0];
  const who = h.customer === ALL ? '整份任务（all）' : '这家任务（' + h.customer + '）';
  out(`DONE ${date} customer=${customer} status=complete by=${h.customer} at=${h.at} note=${h.note || ''}`);
  out(`→ ${date} ${who} **已经成功跑完过**：不要再做${h.customer === ALL ? '任何节' : '这一家的节'}（重复跑会给示例企业B多消耗一批 docx ≈ ¥74、并重复投放）。`);
  out('  若用户明确要求重跑某节，按用户指令执行；否则汇报一行「今天已成功跑过」即可。');
  return 1;
}

function cmdMark(p, date, status, customer, note) {
  if (!okDate(date)) throw new Error('日期不合法：' + date);
  if (!STATUSES.includes(status)) throw new Error('status 只能是 ' + STATUSES.join('|'));
  // 1102 P0：读-改-写必须在同一把锁里。只给 tmp 加 pid 挡不住「两个进程各读旧版、
  // 后写者整段盖掉先写者」——12 个并发 mark 实测只剩 4 行，且全部退 0。
  withLock(p, () => {
    const j = load(p, true);
    j.runs = j.runs.filter((r) => !(r.date === date && r.customer === customer));
    j.runs.push({ date, customer, status, note: note || '', at: new Date().toLocaleString('zh-CN') });
    save(p, j);
  });
  out(`已记账：${date} customer=${customer} status=${status}${note ? ' note=' + note : ''}`);
  if (status === 'partial') out('（partial 不挡重跑：修完失败项再跑时第零步仍会放行）');
  return 0;
}

function cmdRemove(p, date, customer) {
  const removed = withLock(p, () => {
    const j = load(p, true);
    const n0 = j.runs.length;
    j.runs = customer ? j.runs.filter((r) => !(r.date === date && r.customer === customer)) : j.runs.filter((r) => r.date !== date);
    if (j.runs.length === n0) return 0;
    save(p, j);
    return n0 - j.runs.length;
  });
  if (!removed) { out(`台账里没有 ${date}${customer ? '/' + customer : ''} 的记录（未改动）`); return 0; }
  out(`已删除 ${date}${customer ? '（customer=' + customer + '）' : '（该日全部客户）'} 的记录 ${removed} 条 —— 同日再触发时第零步会放行（跑完记得再 mark 一次）`);
  return 0;
}

function cmdList(p) {
  const j = load(p, true);
  out('台账 = ' + p);
  if (!j.runs.length) { out('（空）'); return 0; }
  const today = localToday();
  for (const r of j.runs.slice(-14)) out(`  ${r.date === today ? '★' : ' '} ${r.date}  ${String(r.customer).padEnd(10)} ${r.status.padEnd(8)} ${r.note || ''}`);
  out(`共 ${j.runs.length} 条（只显示最近 14 条）`);
  return 0;
}

function selftest() {
  const os = require('os');
  const tmp = path.join(os.tmpdir(), 'daily_guard_' + Date.now() + '.json');
  let pass = 0, total = 0;
  const chk = (n, c) => { total++; if (c) { pass++; out('  ✅ ' + n); } else out('  ❌ ' + n); };
  const today = localToday();
  const yesterday = localToday(new Date(Date.now() - 86400000));
  const A = '示例企业A', B = '示例企业B';

  chk('空台账：check = 0（放行）', cmdCheck(tmp, today, ALL) === 0);
  chk('partial 不挡重跑', cmdMark(tmp, today, 'partial', A, '某节失败') === 0 && cmdCheck(tmp, today, A) === 0);
  cmdMark(tmp, today, 'complete', A, 'A 全绿');
  chk('complete 后 check = 1（拦下重复跑）', cmdCheck(tmp, today, A) === 1);
  chk('complete 只挡当天，昨天不受影响', cmdCheck(tmp, yesterday, A) === 0);
  // ⚠ 这两条就是本次改键的**全部目的**（旧 date-only 键会让下面的第 2 条直接退出码 1）
  chk('complete **只拦同客户**：A 跑完不挡 B', cmdCheck(tmp, today, B) === 0);
  chk('具名客户跑完不拦 all 查询（all 只认 all 行）', cmdCheck(tmp, today, ALL) === 0);
  cmdMark(tmp, today, 'complete', ALL, '整份全绿');
  chk('all 行拦任意具名客户', cmdCheck(tmp, today, B) === 1);
  chk('all 行也拦 all 查询', cmdCheck(tmp, today, ALL) === 1);
  chk('同日重复 mark 覆盖不产生重复行（同客户）',
    (cmdMark(tmp, today, 'partial', A, '改成 partial'), load(tmp).runs.filter((r) => r.date === today && r.customer === A).length === 1));
  chk('不同客户同日各自一行（A partial + all complete）',
    load(tmp).runs.filter((r) => r.date === today).length === 2);
  let threw = false;
  try { cmdMark(tmp, today, 'whatever', A); } catch { threw = true; }
  chk('非法 status 被拦', threw);
  threw = false;
  try { cmdMark(tmp, '2026/09/17', 'complete', A); } catch { threw = true; }
  chk('非法日期被拦', threw);
  threw = false;
  try { cmdMark(tmp, '2026-02-30', 'complete', A); } catch { threw = true; }
  chk('不存在的日历日期被拦（2026-02-30）', threw);
  chk('remove 掉当天该客户记录后仍被 all 行拦（验「只删指定客户」）',
    (cmdRemove(tmp, today, A), cmdCheck(tmp, today, A) === 1));
  chk('remove 该日全部客户后 check 恢复放行', cmdRemove(tmp, today) === 0 && cmdCheck(tmp, today, ALL) === 0);
  chk('remove 不存在的日期不报错也不改台账', cmdRemove(tmp, yesterday) === 0 && load(tmp).runs.length === 0);
  // 老行迁移：手写一份没有 customer 的旧台账，载入后必须能拦住 all 查询
  const legacyFile = path.join(os.tmpdir(), 'daily_guard_legacy_' + Date.now() + '.json');
  fs.writeFileSync(legacyFile, JSON.stringify({ runs: [{ date: today, status: 'complete', note: '老行', at: 'x' }] }, null, 1), 'utf8');
  chk('老行（无 customer）载入即迁成 all 且拦住 all 查询', cmdCheck(legacyFile, today, ALL) === 1);
  chk('老行迁移**写回**了台账（磁盘上已带 customer=all）',
    JSON.parse(fs.readFileSync(legacyFile, 'utf8')).runs[0].customer === ALL);
  try { fs.unlinkSync(legacyFile); } catch {}
  try { fs.unlinkSync(tmp); } catch {}
  out(`\n自测：${pass}/${total} 通过`);
  return pass === total ? 0 : 1;
}

function main() {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
  if (argv.includes('--selftest')) return selftest();
  const ledger = flag('--ledger') || LEDGER;
  const cmd = argv[0];
  const pos = argv.slice(1).filter((a) => !a.startsWith('--') && a !== flag('--status') && a !== flag('--note')
    && a !== flag('--ledger') && a !== flag('--customer'));
  const kw = { today: localToday(), yesterday: localToday(new Date(Date.now() - 86400000)) };
  const raw = pos[0] || '';
  const date = kw[raw] || (okDate(raw) ? raw : localToday());
  const customer = normCustomer(flag('--customer'));
  if (cmd === 'check') return cmdCheck(ledger, date, customer);
  if (cmd === 'mark') return cmdMark(ledger, date, flag('--status') || 'complete', customer, flag('--note'));
  if (cmd === 'remove') return cmdRemove(ledger, date, flag('--customer') ? customer : null);
  if (cmd === 'list') return cmdList(ledger);
  out('用法：check [日期|today] [--customer <客户|all>] | mark [日期|today] --status complete|partial [--customer <客户|all>] [--note "…"] | remove [日期|today] [--customer <客户>] | list | --selftest');
  return 2;
}

// 1101：被 require 时不得先跑一遍 CLI（同 skip_days.js 的 1026 教训）。
// preflight.js 复用 rowBlocks —— 「这一行拦不拦这次查询」只允许有一份实现。
module.exports = { LEDGER, ALL, STATUSES, load, save, rowBlocks, okDate, localToday, normCustomer, cmdCheck, cmdMark, cmdList };

if (require.main === module) {
  try { process.exit(main()); } catch (e) { console.error('❌ ' + e.message); process.exit(3); }
}
