'use strict';
// scripts/shunqi-quota.js —— 逐账号读顺企网额度/站点/店铺身份（只读，不发布）。
//
// 为什么需要：顺企额度是「账号级」的（产品与新闻两套卡片，且随会员等级变化，文档里 0915 记的
// 20 篇/日现在已经变成 80），创作篇数必须按账号当日剩余来定，不能写死。
//
// 读什么（产品页 / 新闻页各六张卡）：
//   发布上限 / 已发布 / 还可发布 / 今日剩余 / 每日上限 / 积分余额
// 另从会员中心读 店铺名【ID:xxxx】，从产品/新闻列表的公开链接读站点城市。
//
// 用法：
//   node scripts/shunqi-quota.js --all
//   node scripts/shunqi-quota.js --ent 示例企业A1 --ent 示例企业A2
//   node scripts/shunqi-quota.js --all --out 产物库/文档/顺企额度-YYYYMMDD.json
// 输出（默认）：publish-pipeline/auth-state/shunqi-quota.json
//
// 口径：只读；拿不到就写 error/needsLogin，不猜数字（规划器据此拒排，不静默按 0）。
const fs = require('fs');
const path = require('path');
const { loadConfig, TMP } = require('../lib/wsroot');
const cfg = loadConfig();
const store = require('../auth-manager/store');
const ports = require('../auth-manager/ports');
const driver = require('../lib/driver');
driver.enableExitCleanup();   // 1208：异常/退出也要关掉本进程自己拉起的实例
const publock = require('../lib/publock');
const { closeWorkPages } = require('../lib/helpers');
const { writeJsonAtomic } = require('../lib/atomic-write');
const alias = require('../lib/enterprise-alias');

const OUT_DEFAULT = path.join(__dirname, '..', 'auth-state', 'shunqi-quota.json');
const PRODUCT_URL = 'https://cp.11467.com/home/product/index';
const NEWS_URL = 'https://cp.11467.com/home/personal/news';
const MEMBER_URL = 'https://cp.11467.com/home/personal/index';
// 顺企城市站拼音 → 中文（只列服务圈常见城市；映射不到保留拼音，规划器会点名，不猜）
const CITY_CN = {
  dongguan: '东莞', shenzhen: '深圳', guangzhou: '广州', foshan: '佛山',
  huizhou: '惠州', zhongshan: '中山', zhuhai: '珠海', jiangmen: '江门',
  beijing: '北京', shanghai: '上海', hangzhou: '杭州', nanjing: '南京',
  suzhou: '苏州', wuhan: '武汉', changsha: '长沙', chengdu: '成都',
  chongqing: '重庆', tianjin: '天津', zhengzhou: '郑州', qingdao: '青岛',
  xiamen: '厦门', fuzhou: '福州', nanchang: '南昌', hefei: '合肥',
};

const args = process.argv.slice(2);
const pickArg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const all = args.includes('--all');
const ents = [];
// 账号代码→中文名（正本＝run-shunqi-account.js 的 ENT；prompt §3c 要求命令行只允许 ASCII，而登记簿的键是中文名。
// 1111 实测：直接传 a1 会查不到登记簿、被判 not-authorized，再叠上下面的整体覆盖，等于自己把基线文件清空。
const ENT_CODE = { net: '示例企业A', a1: '示例企业A1', a2: '示例企业A2', a3: '示例企业A3', a4: '示例企业A4' };
for (let i = 0; i < args.length; i++) if (args[i] === '--ent' && args[i + 1]) ents.push(ENT_CODE[args[i + 1]] || args[i + 1]);
const outFile = pickArg('--out') ? path.resolve(pickArg('--out')) : OUT_DEFAULT;
const log = (...a) => console.log('[' + new Date().toTimeString().slice(0, 8) + ']', ...a);

function targetEnterprises() {
  if (ents.length) return ents;
  if (all) {
    // 1029 B2：--all 必须列出**全部账号位**（含未授权/锁占用），否则任务书要求「逐账号点名」
    // 时 JSON 里根本没有这个键，只能误读成「没这家」。是否可扫由 scanOne 判定（skipped）。
    const out = new Set(store.loadEnterprises().list || []);
    for (const [name, a] of Object.entries(alias.aliases() || {})) {
      if (!a || !Array.isArray(a.platforms) || a.platforms.includes('shunqi')) out.add(name);
    }
    return [...out];
  }
  throw new Error('要指定 --all 或 --ent <企业>');
}

// 页面内解析：标签卡 + 会员中心店铺身份 + 公开链接站点
const PARSE = () => {
  const labels = ['发布上限', '已发布', '还可发布', '今日剩余', '每日上限', '积分余额'];
  const lines = document.body.innerText.split('\n').map((s) => s.trim()).filter(Boolean);
  const cards = {};
  for (const lab of labels) {
    const i = lines.findIndex((l) => l === lab || l.startsWith(lab));
    if (i <= 0) continue;
    for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
      const m = lines[j].replace(/[,，\s]/g, '').match(/^(\d+)$/);
      if (m) { cards[lab] = Number(m[1]); break; }
    }
  }
  const text = document.body.innerText;
  const level = (text.match(/(钻石|黄金|白银|普通|VIP)会员/) || [])[0] || null;
  const shop = text.match(/([^\n【】]{2,40})【ID:(\d+)】/) || [];
  const links = Array.from(document.querySelectorAll('a[href*=".11467.com/"]'))
    .map((a) => a.href)
    .filter((h) => /\.11467\.com\/(info|news)\//.test(h));
  let host = '';
  try { host = links.length ? new URL(links[0]).host : ''; } catch (_) {}
  // 公司资料页：所在城市/工商名/地址（站点城市最可靠的来源；b2b 子域不含城市）
  const val = (sel) => { const e = document.querySelector(sel); return e ? String(e.value || '').trim() : null; };
  return { cards, level, shopName: shop[1] ? shop[1].trim() : null, shopId: shop[2] || null, host, sampleLink: links[0] || '',
    city: val('#szcs'), companyName: val('#dwqm'), address: val('#address') };
};

async function scanOne(ent) {
  const st = store.loadState(ent).shunqi;
  if (!st || st.status !== 'authorized') return { ent, skipped: 'not-authorized' };
  const lock = await publock.acquire(ent, 'shunqi', { source: 'quota-scan' }, { waitMs: 60000, log });
  if (!lock) return { ent, skipped: 'locked' };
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
    browser = await driver.connect(pcfg.port, {
      ensureFn: () => driver.ensureChrome(pcfg, { headless: cfg.headless !== false, startMinimized: true }), log,
    });
    const ctx = browser.contexts()[0];
    const page = await ctx.newPage();
    const out = { ent, readAt: new Date().toISOString() };
    const visit = async (url, key) => {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => log(`  ${ent} 打开失败 ${key}: ${e.message.slice(0, 60)}`));
      await page.waitForTimeout(3000);
      if (/home\/login|\/login\//i.test(page.url())) return { needsLogin: true, url: page.url() };
      const r = await page.evaluate(PARSE).catch(() => null);
      return r || { error: 'parse-failed', url: page.url() };
    };
    out.product = await visit(PRODUCT_URL, 'product');
    out.news = await visit(NEWS_URL, 'news');
    const mem = await visit(MEMBER_URL, 'member');
    out.member = mem;
    out.company = await visit('https://cp.11467.com/home/personal/company_info', 'company');
    // 汇总
    out.points = (out.product && out.product.cards && out.product.cards['积分余额']) || (out.news && out.news.cards && out.news.cards['积分余额']) || null;
    out.shopName = (mem && mem.shopName) || (out.product && out.product.shopName) || null;
    out.shopId = (mem && mem.shopId) || null;
    out.level = (mem && mem.level) || (out.product && out.product.level) || (out.news && out.news.level) || null;
    out.productHost = (out.product && out.product.host) || null;
    out.newsHost = (out.news && out.news.host) || null;
    // 站点城市从**新闻列表**的商铺子域取：<城市拼音><店铺号>.11467.com（产品列表首行常是
    // hezuo.11467.com 合作站，不能当城市）。去掉尾部数字再映射中文；映射不到就保留拼音并标 raw。
    out.siteCityRaw = (() => {
      const first = String(out.newsHost || '').split('.')[0] || '';
      return first.replace(/\d+$/, '') || null;
    })();
    // 优先用公司资料的「所在城市」（#szcs）；b2b 子域（38456448.b2b.11467.com）不含城市，
    // 新闻子域（dongguan0626223）只在部分账号上可用 ⇒ 都只作兜底。
    out.siteCity = (out.company && out.company.city) || CITY_CN[out.siteCityRaw] || out.siteCityRaw || null;
    out.companyName = (out.company && out.company.companyName) || null;
    if (out.product && out.product.needsLogin || out.news && out.news.needsLogin) out.needsLogin = true;
    return out;
  } catch (e) {
    return { ent, error: String(e.message || e).slice(0, 160) };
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
  const list = targetEnterprises();
  log(`扫额度：${list.join('、')}`);
  // 合并写：先读旧账，只覆盖本次真扫到的账号。1111 实测教训——旧版整体覆盖，单号扫描（或某号被判
  // not-authorized）会把别的账号的 shopId 基线与额度一起抹掉，而 shunqi.v4 的 assertShop 靠这份基线判店 ⇒ 全班停摆。
  let accounts = {};
  try {
    const prev = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    if (prev && prev.accounts && typeof prev.accounts === 'object') accounts = prev.accounts;
  } catch (_) { /* 首次或读不了，从空开始 */ }
  for (const ent of list) {
    const r = await scanOne(ent);
    // 扫失败（未授权/被锁/异常）不清该账号已有基线：留住旧 shopId 与额度，只打上本次状态。
    // 真掉登录也不会发错店——assertShop 每次现场重读【ID:…】比对，读不到就拒发。
    if ((r.skipped || r.error) && accounts[ent] && accounts[ent].shopId) {
      accounts[ent] = Object.assign({}, accounts[ent], { ent, skippedNow: r.skipped || r.error, skippedAt: new Date().toISOString() });
    } else accounts[ent] = r;
    if (r.skipped) log(`  ${ent}: 跳过（${r.skipped}）`);
    else if (r.error) log(`  ${ent}: ❌ ${r.error}`);
    else if (r.needsLogin) log(`  ${ent}: ❌ 登录态失效，需要重新授权`);
    else {
      const p = r.product && r.product.cards || {};
      const n = r.news && r.news.cards || {};
      log(`  ${ent}: 产品 ${p['今日剩余'] ?? '?'}/${p['每日上限'] ?? '?'}（总剩 ${p['还可发布'] ?? '?'}）`
        + ` · 新闻 ${n['今日剩余'] ?? '?'}/${n['每日上限'] ?? '?'}（总剩 ${n['还可发布'] ?? '?'}）`
        + ` · 积分 ${r.points ?? '?'} · 店铺 ${r.shopName || '?'}【${r.shopId || '?'}】· 站点 ${r.siteCity || '?'}`);
    }
  }
  const out = { schema: 1, scannedAt: new Date().toISOString(), accounts };
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  writeJsonAtomic(outFile, out);
  log('已写入', outFile);
})().catch((e) => { console.error('❌', e.message); process.exit(1); });
