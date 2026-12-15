#!/usr/bin/env node
/**
 * 顺企「账号 ↔ 产品分类/参数模板」一致性门禁（1111 新增）
 *
 * 为什么要它：1110 那 8 篇「顺企网发布被拒: 分类选择错误」全是示例企业A1／示例企业A3 的稿带着示例企业A4 的
 * 类目「软件开发/APP开发」＋模板「公司」——改写存量池时沿用了原稿 frontmatter，换了账号没重算。
 * 账号没有的类目提交必被后台拒，而 worker 按可重试错误一路重试到 retry=23，白烧 23 次浏览器会话。
 * 1111 体检实测：1109 批次 43 篇里 72 处不符、今天（1111）批次仍在新增 2 处——不是历史遗留。
 *
 * 判据两处，各司其职：
 *   选定表正本＝publish-pipeline/cron/shunqi-account-templates.json（每账号用哪个类目＋哪个模板）
 *   后台实读正本＝publish-pipeline/auth-manager/shunqi-templates/<账号>.json 的
 *                 product.categoriesConfigured[].name ／ product.paramTemplates[].name
 * 启动即断言「选定表的值必须存在于后台实读结果」⇒ 有人只改选定表、后台改了名，当场报，不静默发错。
 *
 * 用法：
 *   node publish-pipeline/scripts/shunqi_cat_gate.js --date 20261111 [--apply]   # 体检当天全部顺企批次
 *   node publish-pipeline/scripts/shunqi_cat_gate.js --batch example_a-1111-示例企业A1-sq.json --apply
 *   node publish-pipeline/scripts/shunqi_cat_gate.js --show a1                    # 现读账号可选值
 * 退码：0＝全绿（含已纠正）；1＝有纠不动的项（不许交 worker）；2＝数据源读不到/选定表漂移。
 *
 * ⚠ 本脚本只改 input/ 下的批次 JSON（发布实际读它），不改 产物库 的 md——md 的 frontmatter
 *   错了会在下次成批时再被带进来、再被这里纠正，发不出去的是批次不是 md；要根治在写稿侧
 *   （prompt.txt §2c 已加「换账号必须重算类目/模板」硬指令）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const TPL_DIR = path.join(ROOT, 'publish-pipeline', 'auth-manager', 'shunqi-templates');
const SEL_FILE = path.join(ROOT, 'publish-pipeline', 'cron', 'shunqi-account-templates.json');
const INPUT_DIR = path.join(ROOT, 'publish-pipeline', 'input');
const RUNNER = path.join(__dirname, 'run-shunqi-account.js');

// ASCII 账号代码映射。正本＝run-shunqi-account.js 的 ENT 常量，下面每次启动做一致性断言。
const ENT_CODE = { net: '示例企业A', a1: '示例企业A1', a2: '示例企业A2', a3: '示例企业A3', a4: '示例企业A4' };

function assertEntMatchesRunner() {
  let src;
  try { src = fs.readFileSync(RUNNER, 'utf8'); } catch (e) { return '读不到 ' + RUNNER; }
  const m = src.match(/const ENT = \{([^}]*)\}/);
  if (!m) return 'run-shunqi-account.js 里没有 `const ENT = {...}`（映射搬家了，两处都要改）';
  const theirs = {};
  for (const pair of m[1].split(',')) {
    const kv = pair.split(':').map((s) => s.trim().replace(/['"]/g, ''));
    if (kv.length === 2) theirs[kv[0]] = kv[1];
  }
  const a = JSON.stringify(Object.entries(ENT_CODE).sort());
  const b = JSON.stringify(Object.entries(theirs).sort());
  if (a !== b) return '账号代码映射与 run-shunqi-account.js 不符：本脚本 ' + a + ' ≠ 正本 ' + b;
  return null;
}

function loadScanned() {
  if (!fs.existsSync(TPL_DIR)) return null;
  const out = {};
  for (const f of fs.readdirSync(TPL_DIR)) {
    if (!f.endsWith('.json')) continue;
    let d;
    try { d = JSON.parse(fs.readFileSync(path.join(TPL_DIR, f), 'utf8')); } catch (e) { continue; }
    const ent = (d && d.ent) || f.replace(/\.json$/, '');
    const p = (d && d.product) || {};
    out[ent] = {
      cats: (p.categoriesConfigured || []).map((c) => String(c.name || '').trim()).filter(Boolean),
      tpls: (p.paramTemplates || []).map((t) => String(t.name || '').trim()).filter(Boolean),
      scannedAt: d && d.scannedAt,
      file: f,
    };
  }
  return Object.keys(out).length ? out : null;
}

function loadSelection() {
  if (!fs.existsSync(SEL_FILE)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(SEL_FILE, 'utf8'));
    return d && d.accounts ? d.accounts : null;
  } catch (e) { return null; }
}

/** 选定表 ↔ 后台实读 的一致性断言。返回错误数组（空＝一致）。 */
function assertSelection(sel, scanned) {
  const errs = [];
  for (const [ent, v] of Object.entries(sel)) {
    const s = scanned[ent];
    if (!s) { errs.push('选定表有「' + ent + '」但后台扫描文件没有'); continue; }
    if (!s.cats.includes(v.shunqiCat)) errs.push('「' + ent + '」选定类目「' + v.shunqiCat + '」不在后台 categoriesConfigured ' + JSON.stringify(s.cats) + '（扫描 ' + (s.scannedAt || '?') + '）');
    if (!s.tpls.includes(v.shunqiCsTpl)) errs.push('「' + ent + '」选定模板「' + v.shunqiCsTpl + '」不在后台 paramTemplates ' + JSON.stringify(s.tpls) + '（扫描 ' + (s.scannedAt || '?') + '）');
  }
  for (const ent of Object.keys(scanned)) if (!sel[ent]) errs.push('后台有「' + ent + '」的扫描件但选定表没登记它');
  return errs;
}

function listBatchFiles(mmdd) {
  if (!fs.existsSync(INPUT_DIR)) return [];
  const re = new RegExp('^example_a-.*' + mmdd + '.*-sq\\.json$');
  return fs.readdirSync(INPUT_DIR).filter((f) => re.test(f)).map((f) => path.join(INPUT_DIR, f));
}

function asItems(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.items)) return data.items;
  return null;
}

function checkFile(file, sel, scanned, apply) {
  let ok = 0, fixed = 0;
  const fails = [];
  let data;
  const base = path.basename(file);
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return { ok, fixed, fails: [{ file: base, why: 'JSON 读不了: ' + e.message.slice(0, 60) }] }; }
  const items = asItems(data);
  if (!items) return { ok, fixed, fails: [{ file: base, why: '不是数组也没有 items 字段' }] };

  let touched = false;
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const plats = Array.isArray(it.platforms) ? it.platforms : [it.platforms];
    if (!plats.includes('shunqi')) continue;
    if (String(it.shunqiType || 'product') !== 'product') continue;   // 新闻分类非必填，不进此门
    const ent = it.enterprise;
    const s = scanned[ent];
    if (!s) { fails.push({ file: base, id: it.id, ent, why: '后台没有该账号的模板扫描件，无法判类目' }); continue; }
    if (!s.cats.length) { fails.push({ file: base, id: it.id, ent, why: '该账号 categoriesConfigured 为空（先去后台配置或重扫模板）' }); continue; }
    const pick = sel[ent];

    const wantCat = String(it.shunqiCat || '').trim();
    if (pick ? wantCat !== pick.shunqiCat : !s.cats.includes(wantCat)) {
      const to = pick ? pick.shunqiCat : (s.cats.length === 1 ? s.cats[0] : null);
      if (!to) fails.push({ file: base, id: it.id, ent, field: 'shunqiCat', now: wantCat || '缺失', allow: s.cats, why: '选定表没登记该账号且后台类目不唯一，不猜' });
      else { it.shunqiCat = to; touched = true; fixed++; console.log('  [顺企类目纠正] ' + ent + ' ' + (it.id || '') + ' 「' + (wantCat || '缺失') + '」→「' + to + '」'); }
    } else ok++;

    const wantTpl = String(it.shunqiCsTpl || '').trim();
    if (wantTpl || pick) {
      if (pick ? wantTpl !== pick.shunqiCsTpl : !s.tpls.includes(wantTpl)) {
        const to2 = pick ? pick.shunqiCsTpl : (s.tpls.length === 1 ? s.tpls[0] : null);
        if (!to2) fails.push({ file: base, id: it.id, ent, field: 'shunqiCsTpl', now: wantTpl || '缺失', allow: s.tpls, why: '选定表没登记该账号且后台模板不唯一，不猜' });
        else if (to2 !== wantTpl) { it.shunqiCsTpl = to2; touched = true; fixed++; console.log('  [顺企模板纠正] ' + ent + ' ' + (it.id || '') + ' 「' + (wantTpl || '缺失') + '」→「' + to2 + '」'); }
      }
    }
  }

  if (touched && apply) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    console.log('  [已回写] ' + base);
  } else if (touched) {
    console.log('  [未回写] ' + base + ' —— 加 --apply 才落盘');
  }
  return { ok, fixed, fails };
}

function main() {
  const argv = process.argv.slice(2);
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const apply = argv.includes('--apply');

  const entErr = assertEntMatchesRunner();
  if (entErr) { console.log('GATE ERROR: ' + entErr); process.exit(2); }

  const scanned = loadScanned();
  if (!scanned) { console.log('GATE ERROR: 读不到账号模板目录 ' + TPL_DIR); process.exit(2); }
  const sel = loadSelection();
  if (!sel) { console.log('GATE ERROR: 读不到选定表 ' + SEL_FILE + '（1111 建的正本，缺它就没法判「该用哪个模板」）'); process.exit(2); }
  const drift = assertSelection(sel, scanned);
  if (drift.length) {
    console.log('GATE ERROR: 选定表与后台实读不符（改一处就要同步另一处）：');
    for (const d of drift) console.log('  - ' + d);
    process.exit(2);
  }

  const show = arg('--show');
  if (show) {
    const ent = ENT_CODE[show] || show;
    const s = scanned[ent], p = sel[ent];
    if (!s) { console.log('GATE ERROR: 账号「' + ent + '」没有模板扫描文件'); process.exit(2); }
    console.log('SHUNQI-CATS ent=' + ent + ' scannedAt=' + (s.scannedAt || '?') + ' file=' + s.file);
    console.log('  选定（发布就用这两个）＝shunqiCat「' + (p && p.shunqiCat) + '」＋shunqiCsTpl「' + (p && p.shunqiCsTpl) + '」');
    console.log('  后台可选 categoriesConfigured=' + JSON.stringify(s.cats));
    console.log('  后台可选 paramTemplates=' + JSON.stringify(s.tpls));
    console.log('  ⇒ 写稿/改写换账号时必须按上面重算，禁止沿用原稿 frontmatter。');
    process.exit(0);
  }

  const batchArg = arg('--batch');
  const date = arg('--date');
  let files;
  if (batchArg) {
    files = [path.isAbsolute(batchArg) ? batchArg : path.join(INPUT_DIR, batchArg)];
    files = files.filter((f) => { if (!fs.existsSync(f)) { console.log('GATE ERROR: 批次文件不存在 ' + f); return false; } return true; });
    if (!files.length) process.exit(2);
  } else {
    if (!/^\d{8}$/.test(date || '')) {
      console.log('USAGE: node shunqi_cat_gate.js (--date YYYYMMDD | --batch <文件名>) [--apply] | --show <net|a1..a4|账号名>');
      process.exit(2);
    }
    files = listBatchFiles(date.slice(4));
    if (!files.length) { console.log('SHUNQI_CAT_GATE CHECK files=0 ok=0 fixed=0 fail=0 :: 当天没有顺企批次文件'); process.exit(0); }
  }

  let ok = 0, fixed = 0;
  const fails = [];
  for (const f of files) { const r = checkFile(f, sel, scanned, apply); ok += r.ok; fixed += r.fixed; fails.push(...r.fails); }

  for (const f of fails) {
    console.log('  [判负] ' + f.file + ' ' + (f.id || '') + ' ' + (f.ent || '') + ' '
      + (f.field ? f.field + '＝' + f.now + '，该账号只允许 ' + JSON.stringify(f.allow) + '（' + f.why + '）' : f.why));
  }
  console.log('SHUNQI_CAT_GATE ' + (apply ? 'APPLY' : 'CHECK') + ' files=' + files.length + ' ok=' + ok
    + ' fixed=' + fixed + ' fail=' + fails.length + (fixed && !apply ? '（未落盘，补 --apply）' : ''));
  process.exit(fails.length ? 1 : 0);
}

main();
