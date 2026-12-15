#!/usr/bin/env node
// scripts/sq_title_precheck.js —— 顺企「发布前标题预检」：拿批次标题逐个到后台搜索，命中的提前改措辞。
//
// 为什么（1124 取证）：11-24 有 63 篇被判「列表未命中新增 ID」，真因是**标题与后台历史稿一字不差**，
//   平台在标题框下方正文提示「您输入的产品名称已存在，请勿重复发送」。该提示不在 layui 弹层，
//   适配器抓不到 ⇒ 报「未捕获到报错文案」→ blocked，原样重发 13 次全败。
//   改措辞（同主题不同表达）后 62 篇全部发出——后台同时在线 4 个「决策路径」变体即为实证。
//   ⇒ 发布前搜一遍，比发布后查 blocked 便宜得多。
//
// 用法：
//   node publish-pipeline/scripts/sq_title_precheck.js --date 20261125
//   node publish-pipeline/scripts/sq_title_precheck.js --date 20261125 --ent a3
//   node publish-pipeline/scripts/sq_title_precheck.js --file publish-pipeline/input/example_a-1125-示例企业A1-sq.json
//   node publish-pipeline/scripts/sq_title_precheck.js --date 20261125 --apply    # 命中项标 blocked（等改标题再 requeue）
//
// 退出码：0=无重复  2=有重复（供质量门/任务书判负）  1=运行错误
// 报告：临时文件\sq-title-precheck-<YYYYMMDD|批次名>.json
//
// ⚠ 只读列表页，不发稿、不改标题。`--apply` 只写 progress 的 status/err，不动批次文件。
// ⚠ 本脚本会 driver.markPublishing（防与 worker 抢同一实例），finally 里已 clearPublishing。
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const PP = path.join(ROOT, 'publish-pipeline');
const { loadConfig } = require(path.join(PP, 'lib', 'wsroot.js'));
const cfg = loadConfig();
const driver = require(path.join(PP, 'lib', 'driver.js'));
driver.enableExitCleanup();   // 1208：异常/退出也要关掉本进程自己拉起的实例
const store = require(path.join(PP, 'auth-manager', 'store.js'));
const ports = require(path.join(PP, 'auth-manager', 'ports.js'));
const publock = require(path.join(PP, 'lib', 'publock.js'));
const { closeWorkPages } = require(path.join(PP, 'lib', 'helpers.js'));

const args = process.argv.slice(2);
const pick = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const DATE = pick('--date');
const FILE = pick('--file');
const POOL = args.includes('--pool');
const ONLY = pick('--ent');
const APPLY = args.includes('--apply');
const LIMIT = Number(pick('--limit') || 0);
const ENT = { net: '示例企业A', a1: '示例企业A1', a2: '示例企业A2', a3: '示例企业A3', a4: '示例企业A4' };
const PROGRESS = path.join(PP, 'progress.json');
const log = (...a) => console.log('[' + new Date().toTimeString().slice(0, 8) + ']', ...a);

const LISTS = [
  ['product', 'https://cp.11467.com/home/product/index'],
  ['news', 'https://cp.11467.com/home/personal/news'],
];

// 行结构同 sq_recheck_blocked.js（1119 实读）：TR 带 `ID: N`，标题取最长锚文本，状态在 cells 里。
const PARSE = () => {
  const rows = Array.from(document.querySelectorAll('tr,li'))
    .filter((e) => e.innerText && /ID:\s*\d+/.test(e.innerText))
    .map((e) => {
      const t = e.innerText.replace(/\s+/g, ' ').trim();
      const cells = Array.from(e.children).map((c) => (c.innerText || '').replace(/\s+/g, ' ').trim());
      const anchors = Array.from(e.querySelectorAll('a')).map((a) => ({ txt: (a.innerText || '').trim(), href: a.href }));
      const titleLink = anchors.filter((x) => x.txt && !/^(编辑|修改|刷新|删除|复制|预览)$/.test(x.txt)).sort((a, b) => b.txt.length - a.txt.length)[0] || { txt: '', href: '' };
      const ext = anchors.map((a) => a.href).filter((h) => /^https?:\/\//.test(h) && !/cp\.11467\.com/.test(h))[0] || '';
      const statusCell = cells.find((c) => /已通过|审核中|未通过|草稿|待审/.test(c)) || '';
      return { text: t.slice(0, 200), title: titleLink.txt, id: ((t.match(/ID:\s*(\d+)/) || [])[1] || ''), statusCell, ext };
    })
    .filter((r) => r.id);
  return { rows, url: location.href };
};

function statusOf(row) {
  const s = row.statusCell + row.text;
  if (/已通过|审核通过/.test(s)) return 'published';
  if (/未通过|驳回|不通过/.test(s)) return 'rejected';
  if (/草稿/.test(s)) return 'draft';
  if (/审核中|待审/.test(s)) return 'pending';
  return 'unknown';
}

// 后台关键词框限 8 字；去掉「示例企业A：」前缀后取前 8 字，命中率最高。
const kwOf = (t) => String(t).replace(/^示例企业A[：:]\s*/, '').replace(/^示例企业A/, '').trim().slice(0, 8);

function loadItems() {
  const out = [];
  if (POOL) {
    // 存量池模式：扫 sq-pool-index.json（items 只有 file/ent/type，标题要从源 md 的 frontmatter 取）
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, '临时文件', 'sq-pool-index.json'), 'utf8'));
    for (const it of j.items || []) {
      let fm = {};
      try {
        const s = fs.readFileSync(path.join(ROOT, '产物库', '文档', it.file), 'utf8');
        const m = s.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        if (m) for (const line of m[1].split(/\r?\n/)) {
          const kv = line.match(/^([A-Za-z_]+):\s*(.*)$/);
          if (kv) fm[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
        }
      } catch (e) { /* 缺文件就跳过 */ }
      const title = String(fm.title || '').trim();
      if (!title) continue;
      out.push({ id: 'pool:' + it.file, title, enterprise: it.ent, shunqiType: it.type, _file: it.file });
    }
    return out;
  }
  if (FILE) {
    const p = path.isAbsolute(FILE) ? FILE : path.join(ROOT, FILE);
    const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!Array.isArray(arr)) throw new Error('批次不是数组: ' + p);
    for (const it of arr) out.push({ ...it, _file: path.basename(p) });
    return out;
  }
  if (!DATE || !/^\d{8}$/.test(DATE)) throw new Error('需要 --date YYYYMMDD 或 --file <批次>');
  const mmdd = DATE.slice(4);
  const dir = path.join(PP, 'input');
  for (const f of fs.readdirSync(dir).filter((n) => new RegExp('^example_a-' + mmdd + '-.*\\.json$').test(n))) {
    const arr = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (!Array.isArray(arr)) continue;
    for (const it of arr) out.push({ ...it, _file: f });
  }
  return out;
}

(async () => {
  let items;
  try { items = loadItems(); } catch (e) { console.log('ERROR: ' + e.message); process.exit(1); }
  if (!items.length) { console.log('NOTHING-TO-CHECK（没有匹配的批次条目）'); process.exit(0); }

  const progress = JSON.parse(fs.readFileSync(PROGRESS, 'utf8'));
  // 只查「还没发成」的：done 的不必查，已 blocked 的交给 sq_recheck_blocked。
  const todo = items.filter((it) => {
    const st = progress[it.enterprise + ':' + it.id + ':shunqi'];
    return !st || st.status !== 'done';
  });
  if (!todo.length) { console.log('NOTHING-TO-CHECK（全部 done）'); process.exit(0); }

  const byEnt = {};
  for (const it of todo) {
    (byEnt[it.enterprise] = byEnt[it.enterprise] || []).push({
      id: it.id, title: String(it.title || '').trim(),
      kind: it.shunqiType === 'news' ? 'news' : 'product',
    });
  }
  const ents = ONLY ? [ENT[ONLY] || ONLY] : Object.keys(byEnt);

  const report = {};
  let dups = 0, checked = 0, errors = 0;

  for (const ent of ents) {
    const list = byEnt[ent] || [];
    if (!list.length) continue;
    if (LIMIT) list.length = Math.min(list.length, LIMIT);
    console.log('==== ' + ent + ' 待检 ' + list.length + ' 篇');
    const st = store.loadState(ent).shunqi;
    if (!st || st.status !== 'authorized') { console.log('SKIP not-authorized ' + ent); errors++; continue; }
    const lock = await publock.acquire(ent, 'shunqi', { source: 'title-precheck' }, { waitMs: 180000, log });
    if (!lock) { console.log('SKIP locked ' + ent); errors++; continue; }
    const pcfg = {
      name: 'shunqi', ...cfg.platforms.shunqi, chromePath: cfg.chromePath,
      browser: cfg.platforms.shunqi.browser || cfg.browser,
      profileDir: store.profileDir(ent, 'shunqi'),
      port: ports.portFor(ent, 'shunqi'),
    };
    let browser = null;
    try {
      driver.markPublishing(pcfg.profileDir);
      driver.ensureChrome(pcfg, { headless: cfg.headless !== false, startMinimized: true });
      browser = await driver.connect(pcfg.port, { ensureFn: () => driver.ensureChrome(pcfg, { headless: cfg.headless !== false, startMinimized: true }), log });
      const page = await browser.contexts()[0].newPage();
      let curKind = null;
      const entDups = [], entClean = [];
      for (const it of list) {
        if (curKind !== it.kind) {
          const url = (LISTS.find((x) => x[0] === it.kind) || LISTS[0])[1];
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          await page.waitForTimeout(3500);
          curKind = it.kind;
        }
        const kw = kwOf(it.title);
        let rows = [];
        try {
          await page.fill('#keyword', kw);
          await page.click('#seach');
          await page.waitForTimeout(4200);
          rows = (await page.evaluate(PARSE)).rows || [];
        } catch (e) {
          console.log('  ERR  ' + it.id + ' ' + e.message.slice(0, 80));
          errors++;
          continue;
        }
        checked++;
        const exact = rows.find((r) => r.title && r.title.trim() === it.title);
        const loose = rows.find((r) => r.title && (r.title.includes(it.title.slice(0, 10)) || it.title.includes(r.title.slice(0, 10))));
        if (exact) {
          dups++;
          entDups.push({ id: it.id, title: it.title, backendId: exact.id, backendTitle: exact.title, state: statusOf(exact), backendText: (exact.text || '').slice(0, 120), match: 'exact' });
          console.log('  DUP  ' + exact.id + ' [' + statusOf(exact) + '] ' + it.title.slice(0, 36));
        } else if (loose) {
          entDups.push({ id: it.id, title: it.title, backendId: loose.id, backendTitle: loose.title, state: statusOf(loose), backendText: (loose.text || '').slice(0, 120), match: 'loose' });
          console.log('  ~DUP ' + loose.id + ' [' + statusOf(loose) + '] ' + it.title.slice(0, 36) + '  ≈ ' + String(loose.title).slice(0, 30));
        } else {
          entClean.push(it.id);
        }
      }
      report[ent] = { total: list.length, dups: entDups, clean: entClean.length };
      if (APPLY) {
        for (const d of entDups) {
          if (d.match !== 'exact') continue; // 宽松匹配只提示，不擅自标 blocked
          const k = ent + ':' + d.id + ':shunqi';
          const cur = progress[k] || {};
          cur.status = 'blocked';
          cur.err = '发布前标题预检：后台已有同题条目（backendId=' + d.backendId + ', ' + d.state + '）——改措辞后再 requeue，原样重发必被拒';
          cur.precheckDup = d.backendId;
          cur.ts = Date.now();
          progress[k] = cur;
        }
      }
    } catch (e) {
      console.log('ERR ' + ent + ' ' + e.message);
      errors++;
    } finally {
      try { if (browser) await closeWorkPages(browser.contexts()[0], log); } catch (_) {}
      try { await driver.recycleLaunched(log); } catch (_) {}   // 1208：只关本进程自己拉起的实例
      try { driver.clearPublishing(pcfg.profileDir); } catch (_) {}
      try { await publock.release(ent, 'shunqi', lock); } catch (_) {}
    }
  }

  const tag = POOL ? 'pool' : (DATE || (FILE ? path.basename(FILE).replace(/\.json$/, '') : 'adhoc'));
  const out = path.join(ROOT, '临时文件', 'sq-title-precheck-' + tag + '.json');
  fs.writeFileSync(out, JSON.stringify({ date: DATE || null, file: FILE || null, checkedAt: new Date().toISOString(), checked, dups, errors, report }, null, 2), 'utf8');
  if (APPLY) fs.writeFileSync(PROGRESS, JSON.stringify(progress, null, 2) + '\n', 'utf8');

  console.log('RESULT checked=' + checked + ' dups=' + dups + ' errors=' + errors + ' applied=' + (APPLY ? 'yes' : 'no') + ' -> ' + out);
  console.log('判读：dups>0 的篇目**不要原样发**——照后台同题条目改措辞（换句式/换落点，别只加日期），改完再交 worker。');
  process.exit(dups ? 2 : (errors ? 1 : 0));
})();