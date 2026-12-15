#!/usr/bin/env node
// scripts/sq_recheck_blocked.js —— 顺企「核验未命中 → blocked」条目的后台复核（只读，可选落账）。
//
// 为什么（1124 夜班取证）：发布器的实搜核验只轮询 6 轮 ×6s，晚入库的稿子会被判「列表未命中新增 ID」
// 记 blocked；但**顺企后台列表里 审核中/草稿/未通过 都出现在同一张表**，所以「后台查无此行」＝
// 提交根本没生效（静默丢稿），不是「审核中」。11-24 实测：68 篇非 done 里 4 篇已发布、64 篇查无。
//
// 用法：
//   node publish-pipeline/scripts/sq_recheck_blocked.js 20261124                  # 只报告
//   node publish-pipeline/scripts/sq_recheck_blocked.js 20261124 --apply          # 命中的已发布条目回补 done+URL
//   node publish-pipeline/scripts/sq_recheck_blocked.js 20261124 --ent a3         # 只查一个账号（a1/a3/net）
// 输出：临时文件\sq-recheck-blocked-<YYYYMMDD>.json
//
// ⚠ 本脚本会 driver.markPublishing（防止与 worker 抢同一实例）；finally 里已 clearPublishing。
//   手动跑完若 preflight 报 STOP:busy beating=N，就是心跳没清，清掉即可。
// ⚠ 只读列表页，不发稿、不重投；判定「未创建」的条目交人工决定是否重发（班规：不重投同标题）。
// ⚠ 1130 事故：旧匹配式「前 12 字相同」把 11-26 的旧稿 URL 写成 11-30 的 done（示例企业A 4384a6）。
//   现判据＝lib/sq-recheck-match.js（标题完全相等＋发布日期不早于批次日），回归＝scripts/test-sq-recheck-match.js。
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
const { pickRow } = require(path.join(PP, 'lib', 'sq-recheck-match.js'));

const args = process.argv.slice(2);
// i >= 0：与 sq_requeue_blocked.js 同源缺陷——flag 落在第一个参数位时会被当「没给」而静默用缺省值
const pick = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const DATE = (args[0] && /^\d{8}$/.test(args[0])) ? args[0] : '20261124';
const APPLY = args.includes('--apply');
const ONLY = pick('--ent');
const mmdd = DATE.slice(4);
const ENT = { net: '示例企业A', a1: '示例企业A1', a2: '示例企业A2', a3: '示例企业A3', a4: '示例企业A4' };
const log = (...a) => console.log('[' + new Date().toTimeString().slice(0, 8) + ']', ...a);
const PROGRESS = path.join(PP, 'progress.json');

const LISTS = [
  ['product', 'https://cp.11467.com/home/product/index'],
  ['news', 'https://cp.11467.com/home/personal/news'],
];

// 行结构（1119 实读）：TR 里 cells[2]=标题+分类、cells[4]=状态；行文本带 `ID: N`；公开链接是行内第一个 *.11467.com 的 a。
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
      // 1130：行文本带「发布2026-11-26 00:48:06」——复核必须区分「当天新建」与「历史同名稿」，
      //   否则旧稿会被当成当天成功（示例企业A 4384a6 就是这么被写成 done 的）。
      const pubDate = ((t.match(/发布\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || '');
      return { text: t.slice(0, 200), title: titleLink.txt, id: ((t.match(/ID:\s*(\d+)/) || [])[1] || ''), statusCell, ext, pubDate };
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

(async () => {
  const progress = JSON.parse(fs.readFileSync(PROGRESS, 'utf8'));
  const files = fs.readdirSync(path.join(PP, 'input')).filter((n) => new RegExp('^example_a-' + mmdd + '-.*\\.json$').test(n));
  const byEnt = {};
  for (const f of files) {
    for (const it of JSON.parse(fs.readFileSync(path.join(PP, 'input', f), 'utf8'))) {
      const p = progress[it.enterprise + ':' + it.id + ':shunqi'];
      if (p && p.status !== 'done') {
        byEnt[it.enterprise] = byEnt[it.enterprise] || { product: [], news: [] };
        (byEnt[it.enterprise][it.shunqiType === 'news' ? 'news' : 'product']).push({ id: it.id, title: String(it.title || '').trim(), p });
      }
    }
  }
  if (!Object.keys(byEnt).length) { console.log('NOTHING-TO-CHECK（当天批次里没有非 done 条目）'); process.exit(0); }
  const ents = ONLY ? [ENT[ONLY] || ONLY] : Object.keys(byEnt);
  const report = {};
  let done = 0, pending = 0, missing = 0, staleN = 0, similarN = 0;

  for (const ent of ents) {
    const want = byEnt[ent] || { product: [], news: [] };
    console.log('==== ' + ent + ' 待核 product=' + want.product.length + ' news=' + want.news.length);
    const st = store.loadState(ent).shunqi;
    if (!st || st.status !== 'authorized') { console.log('SKIP not-authorized', ent); continue; }
    const lock = await publock.acquire(ent, 'shunqi', { source: 'recheck-blocked' }, { waitMs: 120000, log });
    if (!lock) { console.log('SKIP locked', ent); continue; }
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
      report[ent] = {};
      for (const [kind, url] of LISTS) {
        const targets = want[kind] || [];
        if (!targets.length) { report[ent][kind] = { rows: 0, hit: [], miss: [] }; continue; }
        const collected = [];
        const maxPages = Math.min(6, Math.ceil(targets.length / 40) + 1);
        for (let pg = 1; pg <= maxPages; pg++) {
          if (pg === 1) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          else {
            const clicked = await page.evaluate((n) => {
              const a = Array.from(document.querySelectorAll('a')).find((x) => (x.innerText || '').trim() === String(n));
              if (a) { a.click(); return true; }
              return false;
            }, pg).catch(() => false);
            if (!clicked) { log('  无分页 ' + pg + '（' + kind + '）'); break; }
          }
          await page.waitForTimeout(pg === 1 ? 4000 : 5000);
          const r = await page.evaluate(PARSE).catch(() => ({ rows: [] }));
          const seen = new Set(collected.map((x) => x.id));
          const fresh = (r.rows || []).filter((x) => !seen.has(x.id));
          collected.push(...fresh);
          log('  ' + kind + ' page' + pg + ' rows=' + (r.rows || []).length + ' fresh=' + fresh.length);
          if (!fresh.length) break;
          const anyPrefix = fresh.some((row) => targets.some((t) => row.title && (row.title.includes(t.title.slice(0, 10)) || t.title.includes(row.title.slice(0, 10)))));
          if (pg >= 2 && !anyPrefix) break;
        }
        // 1130 事故：旧式「前 12 字相同」把 11-26 的旧稿当成 11-30 的成功（假 done）。
        //   现判据＝lib/sq-recheck-match.js（标题完全相等＋发布日期不早于批次日）；
        //   历史同名稿记 STALE、近似题记 similar，都只报告不回补。
        const hits = [], miss = [], stale = [], similar = [];
        const batchDate = DATE.slice(0, 4) + '-' + DATE.slice(4, 6) + '-' + DATE.slice(6, 8);
        for (const t of targets) {
          const picked = pickRow(collected, t.title, batchDate);
          if (picked.row) {
            const row = picked.row;
            const s = statusOf(row);
            hits.push({ id: t.id, title: t.title, backendId: row.id, status: s, statusCell: row.statusCell, url: row.ext, pubDate: row.pubDate });
            if (s === 'published') done++; else pending++;
            if (APPLY) {
              if (s === 'published' && row.ext) {
                t.p.status = 'done'; t.p.url = row.ext; t.p.mode = t.p.mode || 'publish';
                t.p.verifiedBy = 'backend-list recheck ' + DATE; t.p.ts = Date.now();
                delete t.p.err;
              } else {
                t.p.auditState = s; t.p.backendId = row.id;
              }
            }
          } else {
            if (picked.exact) {
              stale.push({ id: t.id, title: t.title, backendId: picked.exact.id, state: statusOf(picked.exact), url: picked.exact.ext, pubDate: picked.exact.pubDate });
              staleN++;
            } else { miss.push(t.id + ' ' + t.title); missing++; }
            if (picked.near.length) {
              similar.push({ id: t.id, title: t.title, rows: picked.near.slice(0, 3).map((r2) => ({ id: r2.id, title: r2.title, pubDate: r2.pubDate, state: statusOf(r2) })) });
              similarN++;
            }
          }
        }
        const hist = {};
        for (const row of collected) { const s = statusOf(row); hist[s] = (hist[s] || 0) + 1; }
        report[ent][kind] = { rows: collected.length, hit: hits, miss, stale, similar, hist };
        for (const h of hits) console.log('   HIT ' + h.status + ' ' + h.backendId + ' ' + (h.pubDate || '?') + ' ' + (h.url || '-') + ' | ' + h.title);
        for (const m of miss) console.log('   MISS ' + m);
        for (const x of stale) console.log('   STALE ' + x.backendId + ' ' + (x.pubDate || '?') + ' ' + (x.url || '-') + ' | ' + x.title + ' ⇒ 历史同名稿，不记 done');
        for (const x of similar) console.log('   ~SIM ' + x.id + ' ' + x.title + ' ⇒ ' + x.rows.map((r2) => r2.id + '(' + (r2.pubDate || '?') + ')').join(','));
      }
    } catch (e) {
      console.log('ERR ' + ent + ' ' + e.message);
    } finally {
      try { if (browser) await closeWorkPages(browser.contexts()[0], log); } catch (_) {}
      try { await driver.recycleLaunched(log); } catch (_) {}   // 1208：只关本进程自己拉起的实例
      try { driver.clearPublishing(pcfg.profileDir); } catch (_) {}
      try { await publock.release(ent, 'shunqi', lock); } catch (_) {}
    }
  }

  const out = path.join(ROOT, '临时文件', 'sq-recheck-blocked-' + DATE + '.json');
  fs.writeFileSync(out, JSON.stringify({ date: DATE, published: done, stillPending: pending, missing, stale: staleN, similar: similarN, report }, null, 2), 'utf8');
  if (APPLY) fs.writeFileSync(PROGRESS, JSON.stringify(progress, null, 2) + '\n', 'utf8');
  console.log('RESULT published=' + done + ' pending=' + pending + ' missing=' + missing + ' stale=' + staleN + ' similar=' + similarN + ' applied=' + (APPLY ? 'yes' : 'no') + ' -> ' + out);
  console.log('判读：published＝后台有「当天新建且已通过」的行（才回补 done）；pending＝审核中/草稿（仍 blocked，等审核）；missing＝后台查无此行＝提交未生效（静默丢稿，交人工决定是否重发）；stale＝后台只有更早的同名稿（旧 URL），不记 done；similar＝近似题，仅供人工判断。');
  process.exit(0);
})();