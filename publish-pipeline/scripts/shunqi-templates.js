'use strict';
// scripts/shunqi-templates.js —— 逐账号盘点顺企模板三件套（只读，不发布）：
//   关键词模板（#keywordsselect + /home/keywords/getinfobyid）
//   参数模板（#canshuselect + /home/canshu/getcanshubyid）
//   产品分类（/home/product/ajaxgetalltype 全量类目 + 表单里已配置的 catid 选项）
//   新闻分类（新闻表单分类面板的可见层级，只作清单参考）
//
// 为什么先扫描再选：模板名/类目是各账号后台自己配的，代码造不出来；不先盘点就按主题选，
// 只会在发布时静默落到默认模板（0924 实测：参数只落 1 行、分类为空直接报「行业不能为空」）。
//
// 用法：
//   node scripts/shunqi-templates.js --all
//   node scripts/shunqi-templates.js --ent 示例企业A1
// 输出：publish-pipeline/auth-manager/shunqi-templates/<企业>.json
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../lib/wsroot');
const cfg = loadConfig();
const store = require('../auth-manager/store');
const ports = require('../auth-manager/ports');
const driver = require('../lib/driver');
driver.enableExitCleanup();   // 1208：异常/退出也要关掉本进程自己拉起的实例
const publock = require('../lib/publock');
const { closeWorkPages } = require('../lib/helpers');
const { writeJsonAtomic } = require('../lib/atomic-write');

const OUT_DIR = path.join(__dirname, '..', 'auth-manager', 'shunqi-templates');
const PRODUCT_URL = 'https://cp.11467.com/home/product/product_add';
const NEWS_URL = 'https://cp.11467.com/home/personal/news_add';
const args = process.argv.slice(2);
const pickArg = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const ents = [];
for (let i = 0; i < args.length; i++) if (args[i] === '--ent' && args[i + 1]) ents.push(args[i + 1]);
const log = (...a) => console.log('[' + new Date().toTimeString().slice(0, 8) + ']', ...a);

function targets() {
  if (ents.length) return ents;
  if (args.includes('--all')) {
    return (store.loadEnterprises().list || []).filter((e) => {
      const s = store.loadState(e).shunqi;
      return s && s.status === 'authorized';
    });
  }
  throw new Error('要指定 --all 或 --ent <企业>');
}

const READ_PRODUCT = async () => {
  const optList = (sel) => {
    const s = document.querySelector(sel);
    if (!s) return [];
    return Array.from(s.options).map((o) => ({ id: String(o.value || ''), name: String(o.text || '').trim() })).filter((o) => o.id);
  };
  const post = async (url, body) => {
    const r = await fetch(url, { method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' }, body });
    const t = await r.text();
    try { return JSON.parse(t); } catch (_) { return { _text: t }; }
  };
  const kw = optList('#keywordsselect');
  for (const o of kw) {
    const j = await post('/home/keywords/getinfobyid', 'id=' + encodeURIComponent(o.id));
    o.values = (j && j.data && Array.isArray(j.data.value)) ? j.data.value.map((v) => String(v || '').trim()).filter(Boolean) : [];
    o.title = (j && j.data && j.data.title) || null;
  }
  const cs = optList('#canshuselect');
  for (const o of cs) {
    const j = await post('/home/canshu/getcanshubyid', 'id=' + encodeURIComponent(o.id));
    const d = (j && j.data) || null;
    o.rows = d ? { n1: d.n1 || '', v1: d.v1 || '', n2: d.n2 || '', v2: d.v2 || '', n3: d.n3 || '', v3: d.v3 || '' } : null;
    o.title = (d && d.title) || null;
  }
  // 全量类目：ajaxgetalltype 返回 <select> HTML
  let all = [];
  try {
    const r = await fetch('/home/product/ajaxgetalltype', { method: 'POST', credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
    const t = await r.text();
    const doc = new DOMParser().parseFromString(t, 'text/html');
    all = Array.from(doc.querySelectorAll('option')).map((o) => ({ value: String(o.value || '').trim(), text: String(o.textContent || '').trim() }))
      .filter((o) => o.value && o.text && !/直接选择|请选择|暂无/.test(o.text));
  } catch (_) {}
  const configured = optList('select[name=catid]').concat(optList('#catid'));
  const uniq = (arr) => { const m = new Map(); for (const x of arr) m.set(x.value + '|' + x.text, x); return Array.from(m.values()); };
  return { keywordTemplates: kw, paramTemplates: cs, categoriesAll: all, categoriesConfigured: uniq(configured),
    csrf: (document.querySelector('input[name=cp_csrf_token]') || {}).value || null };
};

const READ_NEWS = async () => {
  const box = document.querySelector('input[placeholder*="分类"]');
  if (!box) return { categories: [], note: 'no-category-input' };
  box.click();
  await new Promise((r) => setTimeout(r, 1200));
  const texts = [];
  for (const e of Array.from(document.querySelectorAll('li,dd,a,span,dt'))) {
    if (e.offsetParent === null) continue;
    const t = (e.innerText || '').trim();
    if (t && t.length <= 14 && !texts.includes(t)) texts.push(t);
    if (texts.length >= 60) break;
  }
  return { categories: texts, note: 'visible-levels-after-click' };
};

async function scanOne(ent) {
  const st = store.loadState(ent).shunqi;
  if (!st || st.status !== 'authorized') return { skipped: 'not-authorized' };
  const lock = await publock.acquire(ent, 'shunqi', { source: 'template-scan' }, { waitMs: 60000, log });
  if (!lock) return { skipped: 'locked' };
  const pcfg = { name: 'shunqi', ...cfg.platforms.shunqi, chromePath: cfg.chromePath,
    browser: cfg.platforms.shunqi.browser || cfg.browser,
    profileDir: store.profileDir(ent, 'shunqi'), port: ports.portFor(ent, 'shunqi') };
  let browser = null;
  try {
    driver.ensureChrome(pcfg, { headless: cfg.headless !== false, startMinimized: true });
    browser = await driver.connect(pcfg.port, { log });
    const ctx = browser.contexts()[0];
    const page = await ctx.newPage();
    page.on('dialog', (d) => d.dismiss().catch(() => {}));
    await page.goto(PRODUCT_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3500);
    if (/home\/login|\/login\//i.test(page.url())) return { needsLogin: true, url: page.url() };
    const product = await page.evaluate(READ_PRODUCT).catch((e) => ({ error: e.message.slice(0, 100) }));
    await page.goto(NEWS_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3000);
    const news = await page.evaluate(READ_NEWS).catch((e) => ({ error: e.message.slice(0, 100) }));
    return { ent, scannedAt: new Date().toISOString(), product, news };
  } catch (e) {
    return { error: String(e.message || e).slice(0, 160) };
  } finally {
    try { if (browser) { const ctx = browser.contexts()[0]; if (ctx) await closeWorkPages(ctx, log); } } catch (_) {}
    try { if (browser) await browser.close(); } catch (_) {}
    // 1208：只关本进程自己拉起的实例（复用的不动），异常路径也走这里
    try { await driver.recycleLaunched(log); } catch (_) {}
    try { driver.clearPublishing(pcfg.profileDir); } catch (_) {}
    try { lock.release(); } catch (_) {}
  }
}

(async () => {
  const list = targets();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  log('扫模板：' + list.join('、'));
  for (const ent of list) {
    const r = await scanOne(ent);
    if (r.skipped) { log(`  ${ent}: 跳过（${r.skipped}）`); continue; }
    if (r.needsLogin) { log(`  ${ent}: ❌ 登录态失效`); continue; }
    if (r.error) { log(`  ${ent}: ❌ ${r.error}`); continue; }
    const p = r.product || {};
    const f = path.join(OUT_DIR, `${ent}.json`);
    writeJsonAtomic(f, r);
    log(`  ${ent}: 关键词模板 ${(p.keywordTemplates || []).length} · 参数模板 ${(p.paramTemplates || []).length}`
      + ` · 已配置类目 ${(p.categoriesConfigured || []).length} · 全量类目 ${(p.categoriesAll || []).length}`
      + ` · 新闻分类可见 ${((r.news || {}).categories || []).length} -> ${f}`);
  }
})().catch((e) => { console.error('❌', e.message); process.exit(1); });
