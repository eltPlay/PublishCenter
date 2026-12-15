#!/usr/bin/env node
'use strict';
/**
 * sites/official-site/verify-body.js —— 官网文章「正文真的上去了」的前台核验
 *
 * 由来（1127）：1124–1126 共 30 篇正文只落了 summary 一段，但发布器只核「状态=已上线」、
 * 账本全绿，三天没人发现。根因是**判据里没有「前台正文长度」这一项**——状态是后台的、
 * 正文是前台的，两回事。本工具就是补这一项。
 *
 * 判据（三条同时成立才算过）：
 *   1) 前台正文字数 ≥ 期望字数 × --min-ratio（默认 0.85，站点会略微改写空白与标点）
 *   2) 正文中段的 24 字片段原文出现（取自批次 content 的 ~60% 位置，避开导航/页脚套话）
 *   3) 页面标题包含批次标题
 *
 * 用法（每天必跑的就是第一条：发完直接核当天那 10 篇）:
 *   node .../verify-body.js --day 20261127
 *   node .../verify-body.js --report 临时文件/official_backfill_20261127-100000.json
 *   node .../verify-body.js --ids 9310293,9311722 --expect-days 20261124,20261125
 *
 *   --day <YYYYMMDD>  当天批次全核：标题取自批次，NewsId 取自当天发布报告 → 断点 progress.json
 *   --input <f>       批次文件不在标准位置时显式给（配 --day 使用）
 *   --report <f>      回补报告（items 里带 newsId / day / title）
 *   --ids <a,b>       直接给 NewsId（需配 --expect-days 才能拿到期望正文）
 *   --expect-days <d> 批次日期，用 产物库/文档/example官网内容批次/example_content_<d>.json 对照
 *   --min-ratio 0.85  正文字数容差
 *
 * ⚠ 前台是 https://www.example.com/newsinfo/<NewsId>.html；node fetch 会被 WAF 拦（返 000），
 *   所以这里必须走真实浏览器（playwright + 本地 chrome-win64）。
 */
const fs = require('fs');
const path = require('path');
const { midProbe, planForDay } = require('./lib/verify-plan');

const SITE_DIR = __dirname;
const PIPE = path.resolve(SITE_DIR, '..', '..');
const ROOT = path.resolve(PIPE, '..');
const BATCH_DIR = path.join(ROOT, '产物库', '文档', 'example官网内容批次');
const PROGRESS = path.join(PIPE, 'out', 'official_site', 'progress.json');
const FRONT = 'https://www.example.com/newsinfo/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/203.0.113.10 Safari/537.36';

const argv = process.argv.slice(2);
const argOf = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const opt = {
  day: String(argOf('--day', '')).trim(),
  input: argOf('--input', ''),
  report: argOf('--report', ''),
  ids: String(argOf('--ids', '')).split(',').map((s) => s.trim()).filter(Boolean),
  expectDays: String(argOf('--expect-days', '')).split(',').map((s) => s.trim()).filter(Boolean),
  minRatio: parseFloat(argOf('--min-ratio', '0.85')),
  out: argOf('--out', ''),
};

const abs = (p) => (path.isAbsolute(p) ? p : path.join(ROOT, p));

/** 去标签 + 去空白，用于长度与片段比对 */
function plainText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/\s+/g, '');
}

function loadBatch(day, explicit) {
  if (explicit) {
    if (!fs.existsSync(abs(explicit))) throw new Error('找不到批次文件：' + explicit);
    return loadBatchFile(abs(explicit));
  }
  // 1123 之前没有 example_ 前缀，直接用 GEO 官网同源批次发的
  const cands = [
    path.join(BATCH_DIR, 'example_content_' + day + '.json'),
    path.join(ROOT, '产物库', '文档', '官网内容批次', 'website_content_' + day + '.json'),
  ];
  let f = null;
  for (const c of cands) { if (fs.existsSync(c)) { f = c; break; } }
  if (!f) throw new Error('找不到 ' + day + ' 的批次（可用 --input 显式指定）');
  return loadBatchFile(f);
}

function loadBatchFile(f) {
  const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
  const items = Array.isArray(raw) ? raw : (raw.items || []);
  return new Map(items.map((it) => [it.title, it]));
}

/** 当天发布报告（可能不止一份：断点续跑会生成多份，取最新那份的 NewsId 覆盖） */
function latestReport(day) {
  const dir = path.join(ROOT, '临时文件');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => new RegExp('^official_publish_' + day + '-\\d+\\.json$').test(f)).sort();
  } catch (e) { return null; }
  if (!files.length) return null;
  return JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8'));
}

function readProgress() {
  try { return JSON.parse(fs.readFileSync(PROGRESS, 'utf8')); } catch (e) { return {}; }
}

function findChrome() {
  const local = path.join(ROOT, 'chrome-win64', 'chrome.exe');
  if (fs.existsSync(local)) return local;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(PIPE, 'config.json'), 'utf8'));
    if (cfg.chromePath && fs.existsSync(abs(cfg.chromePath))) return abs(cfg.chromePath);
  } catch (e) { /* 忽略 */ }
  return undefined;
}

(async () => {
  // 1) 组计划：{id, day, title}
  let plan = [];
  let batchMap = null;   // --day / --input 时直接复用已加载的批次
  let batchDay = '';
  let missing = [];
  if (opt.day || opt.input) {
    const day = opt.day || ((String(opt.input).match(/(\d{8})/) || [])[1] || '');
    if (!/^\d{8}$/.test(day)) throw new Error('--input 的文件名里没有日期，请配 --day YYYYMMDD');
    batchMap = loadBatch(day, opt.input);
    batchDay = day;
    const rep = latestReport(day);
    const r = planForDay([...batchMap.keys()], rep ? rep.items : [], readProgress());
    plan = r.plan.map((x) => ({ id: x.id, day, title: x.title }));
    missing = r.missing;
    console.log('当天批次 ' + day + '：' + batchMap.size + ' 篇；NewsId 来源＝'
      + (rep ? '发布报告（' + (rep.items || []).filter((x) => x.id).length + ' 条带 id）' : '无发布报告')
      + ' ＋ 断点 progress.json 补齐');
  } else if (opt.report) {
    const rep = JSON.parse(fs.readFileSync(abs(opt.report), 'utf8'));
    plan = (rep.items || [])
      .filter((x) => x.newsId && !x.error)
      .map((x) => ({ id: String(x.newsId), day: String(x.day), title: x.title }));
  } else if (opt.ids.length && opt.expectDays.length) {
    // 用首发报告补 NewsId
    for (const d of opt.expectDays) {
      const rep = latestReport(d);
      if (!rep) throw new Error('找不到 ' + d + ' 的发布报告');
      for (const it of rep.items || []) {
        if (opt.ids.includes(String(it.id))) plan.push({ id: String(it.id), day: d, title: it.title });
      }
    }
  } else {
    throw new Error('用法：--day YYYYMMDD（每天必跑）或 --report <回补报告> 或 --ids a,b --expect-days <日期>');
  }
  if (!plan.length && !missing.length) throw new Error('核验计划为空');

  // 2) 期望值（批次正文）
  const batches = new Map();
  if (batchMap) batches.set(batchDay, batchMap);
  for (const p of plan) {
    if (!batches.has(p.day)) batches.set(p.day, loadBatch(p.day));
  }
  for (const p of plan) {
    const it = batches.get(p.day).get(p.title);
    if (!it) throw new Error('批次里找不到标题：' + p.title);
    p.expect = plainText(it.content || it.html || '');
    p.probe = midProbe(p.expect);
  }

  const results = [];
  let pass = 0, fail = 0;

  // 3) 缺 NewsId 的篇目：当天没建成稿（或发布报告丢了）——一票判负，但单独记原因，
  //    别和「上了线但正文短」混成一条，处置不一样（前者要补发、后者要回补正文）。
  for (const t of missing) {
    results.push({ id: '', day: batchDay, title: t, ok: false, reasons: ['当天没建成稿（发布报告与断点都查不到 NewsId）'] });
    fail++;
    console.log('❌ 无 NewsId：' + t);
  }

  // 4) 开浏览器逐篇核验
  if (plan.length) {
    const { chromium } = require(path.join(PIPE, 'lib', 'wsroot')).requirePlaywright();
    const browser = await chromium.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const page = await browser.newPage({ userAgent: UA });
    for (const p of plan) {
      const url = FRONT + p.id + '.html';
      const r = { id: p.id, day: p.day, title: p.title, url };
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForTimeout(1800);
        const got = await page.evaluate(() => ({
          title: document.title,
          text: (document.body.innerText || '').replace(/\s+/g, ''),
        }));
        r.frontLen = got.text.length;
        r.expectLen = p.expect.length;
        r.ratio = r.expectLen ? r.frontLen / r.expectLen : 0;
        r.hasProbe = got.text.includes(p.probe);
        r.titleHit = got.title.includes(p.title.slice(0, 12));
        const reasons = [];
        if (r.ratio < opt.minRatio) reasons.push('正文偏短(' + r.frontLen + '/' + r.expectLen + ')');
        if (!r.hasProbe) reasons.push('中段片段缺失：「' + p.probe.slice(0, 12) + '…」');
        if (!r.titleHit) reasons.push('标题不符(' + got.title + ')');
        r.ok = reasons.length === 0;
        r.reasons = reasons;
        if (r.ok) { pass++; console.log('✅ ' + p.id + ' 前台 ' + r.frontLen + ' 字 / 期望 ' + r.expectLen + '（' + (r.ratio * 100).toFixed(0) + '%） ' + p.title); }
        else { fail++; console.log('❌ ' + p.id + ' ' + reasons.join('；') + ' | ' + p.title); }
      } catch (e) {
        r.ok = false; r.error = e.message.split('\n')[0]; fail++;
        console.log('❌ ' + p.id + ' 打不开：' + r.error);
      }
      results.push(r);
      await page.waitForTimeout(300);
    }
    await browser.close();
  }

  const summary = { time: new Date().toISOString(), day: batchDay || null, total: plan.length + missing.length, pass, fail, missing, minRatio: opt.minRatio, results };
  const outFile = abs(opt.out || path.join('临时文件', 'official_verify_body_' + new Date().toISOString().replace(/[:.]/g, '-') + '.json'));
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(summary, null, 2), 'utf8');
  console.log('\n核验结果：通过 ' + pass + ' / 失败 ' + fail + ' → ' + outFile);
  if (fail > 0) process.exitCode = 1;
})().catch((e) => { console.error('FAIL ' + e.message); process.exit(1); });
