// site-ledger.js —— 根目录 `website_progress.json`（GEO 官网内容「跨批选题去重账本」）的**唯一读写实现**。
//
// 为什么单列一个模块（0922）：这份账本有三个消费方——回写方 `create_website_content.js`（skill）、
//   修复方 `工具脚本/fix_site_ledger.js`、门禁 `runtime/selfcheck.js` 的「1q」节。三处各写一套解析，
//   形态一变就必然漂；而它们漂的表现正是「明明写了却查不到」（0915 就这么静默丢了 0909/0910/0911
//   三批共 30 条）。所以形态判据与读写只保留这一份，谁要读要写都调这里。
//
// 形态（0922 起）：`{ "<企业名>": [标题…], "_note": "…" }`
//   - 以 `_` 开头的键是**说明字段**，不是企业段（与本仓其它台账 daily-run-log.json / skip-days.json 同规矩）。
//   - 老形态是一个**扁平字符串数组**（无企业维度）。读到老形态时，按调用方给的**本次企业名**归位——
//     改之前只有一家企业跑这条链（示例企业A），所以归位不会错配；不归位就等于账本废掉。
//   - ⚠ 为什么必须加企业维度：两客户同日跑时，B 家的选题若与 A 家撞题，会被当成「本家已用过」而
//     **静默跳过**（选题越跑越少，且不报错）。
//
// ⚠ 本文件与 `--out` 目录里那份同名 `website_progress.json`（**本批断点**）不是一回事：
//   断点由 create_website_content.js 自己读写，本模块只管根目录那份**跨批去重**账本。
const fs = require('fs');
const path = require('path');
const { ws } = require('./wsroot');

const LEDGER_PATH = ws('website_progress.json');
const NOTE = '官网内容「跨批选题去重账本」（--out 目录里那份只是本批断点，两者不是一回事）。0922 起由 create_website_content.js 跑完自动回写。**形态＝企业名 -> 标题数组**（0922 起加企业维度：原先是扁平字符串数组，两客户同跑会互相把对方的选题当成已用过而静默跳过）；以 _ 开头的键是说明性字段、不是企业。老扁平数组在首次读到时按本次企业归位。';

/** 读账本。返回 { ok, ledger, legacyArray, hadNewline, err }；形态不对时 ok=false 且带 err（**别猜、别写坏**）。 */
function read(p = LEDGER_PATH) {
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { ok: true, ledger: { _note: NOTE }, hadNewline: true };
    return { ok: false, err: '读不出：' + e.message };
  }
  const hadNewline = raw.endsWith('\n');
  let j;
  try { j = JSON.parse(raw); } catch (e) { return { ok: false, err: '不是合法 JSON：' + e.message }; }
  if (Array.isArray(j)) {
    if (j.some((x) => typeof x !== 'string')) return { ok: false, err: '扁平数组里有非字符串项' };
    return { ok: true, ledger: { _note: NOTE }, legacyArray: j, hadNewline };
  }
  if (j && typeof j === 'object') {
    const bad = Object.entries(j).filter(([k, v]) => !k.startsWith('_') && !Array.isArray(v));
    if (bad.length) return { ok: false, err: '有非数组的企业段: ' + bad.map(([k]) => k).join('、') };
    const badItem = Object.entries(j).find(([k, v]) => !k.startsWith('_') && v.some((x) => typeof x !== 'string'));
    if (badItem) return { ok: false, err: '企业段「' + badItem[0] + '」里有非字符串项' };
    return { ok: true, ledger: j, hadNewline };
  }
  return { ok: false, err: '既不是数组也不是对象' };
}

/** 账本里的企业名列表（**不含** `_` 开头的说明字段） */
function enterprises(ledger) {
  return Object.keys(ledger || {}).filter((k) => !k.startsWith('_'));
}

/** 全账本标题集合（跨企业求并集；门禁用它断言「每个批次标题都在某家名下」） */
function allTitles(ledger) {
  const s = new Set();
  for (const k of enterprises(ledger)) for (const t of ledger[k] || []) s.add(t);
  return s;
}

function write(p, ledger) {
  const tmp = p + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);          // 同卷原子改名：避免写到一半被读到半截 JSON
}

/**
 * 把 titles 并进 `enterprise` 那一段（已存在的跳过）。**去重按本企业算**——别家的选题不占本家的号。
 * titles 为空/企业名缺失 → 不动账本，返回 null。形态不对 → 返回 { error }（不写）。
 */
function sync(titles, enterprise, p = LEDGER_PATH) {
  const list = [...new Set((titles || []).filter(Boolean))];
  if (!enterprise) return null;
  if (!list.length) return null;
  // 1029 C18：read→merge→write 不是原子的；两家企业同日并发 sync 会丢另一家的新增。
  // 拿不到锁就明确返回 error（调用方本次不写），而不是静默覆盖。
  const lock = p + '.lock';
  let lockFd = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { lockFd = fs.openSync(lock, 'wx'); break; }
    catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      try {
        // 崩溃残留：超过 60 秒的锁视为失效，删掉重试一次
        if (Date.now() - fs.statSync(lock).mtimeMs > 60000) fs.unlinkSync(lock);
      } catch (_) {}
    }
  }
  if (lockFd === null) return { error: '账本正被另一个进程写入，本次未写；稍后重跑即可' };
  try {
    const r = read(p);
    if (!r.ok) return { error: r.err };
    const ledger = r.ledger;
    let migrated = false;
    if (Array.isArray(r.legacyArray)) {
      ledger[enterprise] = r.legacyArray.slice();      // 老扁平数组按本次企业归位
      migrated = true;
    }
    const arr = Array.isArray(ledger[enterprise]) ? ledger[enterprise] : [];
    const seen = new Set(arr);
    const added = list.filter((t) => !seen.has(t));
    if (!added.length && !migrated) return { added: 0, total: arr.length, enterprise, migrated: false };
    if (!('_note' in ledger)) ledger._note = NOTE;
    ledger[enterprise] = arr.concat(added);
    write(p, ledger);
    return { added: added.length, total: ledger[enterprise].length, enterprise, migrated };
  } finally {
    try { fs.closeSync(lockFd); } catch (_) {}
    try { fs.unlinkSync(lock); } catch (_) {}
  }
}

/** 本次是哪家企业：显式 override > 配置里的 enterprise 键 > 配置 imageDir 的目录名（约定＝企业配图/<企业名>）。定不出返回 null。 */
function resolveEnterprise(cfg, override) {
  if (override && String(override).trim()) return String(override).trim();
  if (cfg && typeof cfg.enterprise === 'string' && cfg.enterprise.trim()) return cfg.enterprise.trim();
  if (cfg && typeof cfg.imageDir === 'string') {
    const base = path.basename(String(cfg.imageDir).replace(/[\\/]+$/, ''));
    if (base) return base;
  }
  return null;
}

module.exports = { LEDGER_PATH, NOTE, read, write, enterprises, allTitles, sync, resolveEnterprise };
