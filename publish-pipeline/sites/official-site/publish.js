#!/usr/bin/env node
/**
 * sites/official-site/publish.js —— 示例企业A官网（example.com / 阿里云「云速成建站」）自动发文
 *
 * 与既有链路的关系（别混）：
 *   · 13 平台发布中心 = publish-pipeline/index.js + platforms/*.v4.js（**基于浏览器 page**）
 *   · GEO 官网        = .workbuddy/skills/geo-article-generator（端口 9222）
 *   · 本站            = 本目录（**纯 HTTP + 自管 Cookie**，后台主机在 Chrome 里打不开，
 *                       见 AGENTS.md「示例企业A官网（example.com）发文流程速记」）
 *
 * 之所以没塞进发布中心：适配器契约是 publish(page, item, ...)，强制要 page/Chrome；
 * 但**非浏览器专属的能力一律复用发布中心的库**——断点(../lib/state.js)、发布锁(../lib/publock.js)、
 * 配图压缩(../lib/helpers.js shrinkImageIfNeeded)。将来若出现第二个非浏览器站点，
 * 再把"传输层"抽象进引擎、把本站注册成正式平台（届时本目录即可整体搬走）。
 *
 * 子命令:
 *   check                        检测登录态（不发文）
 *   login                        账密+图形验证码登录（验证码图落盘、等 agent 写答案）
 *   probe                        抓「新增文章」页控件结构，供日后维护选择器
 *   publish --input <批次 JSON> [--skip N] [--limit N] [--dry-run] [--force]
 *                                按素材建稿发文（正文穿插配图）并触发整站发布
 *
 * 批次素材 = 产物库/文档/官网内容批次/website_content_YYYYMMDD.json
 * （数组；字段 column/title/subtitle/summary/recommendHome/html，与 GEO 官网批次同源同篇数）
 *
 * 断点：publish-pipeline/out/official_site/progress.json，键=<标题>:official_site
 *       status=done 的条目重跑自动跳过（--force 强制重发）——这是 0914 Phase 0 补的，
 *       此前重跑会**重复建稿**（当时靠手工 --skip 躲过）。
 */
const fs = require('fs');
const path = require('path');

const SITE_DIR = __dirname;                                   // publish-pipeline/sites/official-site
const PIPE = path.resolve(SITE_DIR, '..', '..');              // publish-pipeline
const ROOT = path.resolve(PIPE, '..');                        // 工作空间根
const CFG = JSON.parse(fs.readFileSync(path.join(SITE_DIR, 'config.json'), 'utf8'));

const { createSession } = require(path.join(SITE_DIR, 'lib', 'session.js'));
const { composeBody, absoluteImg } = require(path.join(SITE_DIR, 'lib', 'compose.js'));
const { createSitePublisher } = require(path.join(SITE_DIR, 'lib', 'site-publish.js'));
const publock = require(path.join(PIPE, 'lib', 'publock.js'));
const helpers = require(path.join(PIPE, 'lib', 'helpers.js'));
const { runPublish } = require(path.join(SITE_DIR, 'lib', 'run-publish.js'));

const abs = (p) => (path.isAbsolute(p) ? p : path.join(ROOT, p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[official]', ...a);

const argv = process.argv.slice(2);
const cmd = argv[0] || 'check';
const argOf = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const opt = {
  input: argOf('--input', null),
  limit: parseInt(argOf('--limit', '0'), 10),
  skip: parseInt(argOf('--skip', '0'), 10),
  dryRun: argv.includes('--dry-run'),
  force: argv.includes('--force'),
};

const OUT_DIR = abs(CFG.outDir);
const PROGRESS = path.join(OUT_DIR, 'progress.json');
const PLATFORM = 'official_site';          // 断点/锁里的平台标识
const CATEGORY_ID = CFG.categoryId;        // 612233 = 新闻中心（该站唯一分类）

const session = createSession({ cfg: CFG, root: ROOT, log });

// ---------------------------------------------------------------- 站点接口
/** 上传一张图到站点图片库，返回 {id,url}。上传前按站点上限自动压缩。 */
async function uploadImage(file) {
  const maxBytes = CFG.maxUploadBytes || 9961472;   // 站点 webuploader fileSingleSizeLimit=10MB，留 0.5MB 余量
  const shr = helpers.shrinkImageIfNeeded(file, { maxBytes, outDir: path.join(PIPE, 'out', 'shrink') });
  if (shr.note) log('  ⚠ ' + path.basename(file) + ' ' + shr.note);
  const buf = fs.readFileSync(shr.path);
  const fd = new FormData();
  fd.append('categoryId', '0');
  fd.append('waterPos', '0');
  fd.append('waterUrl', '');
  fd.append('file', new Blob([buf]), path.basename(shr.path));
  const res = await session.http(session.SITE_HOST + '/Admin/Picture/BatchUpload', { method: 'POST', body: fd });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch (e) { /* 可能是 HTML */ }
  if (!j) throw new Error('上传返回非 JSON（' + res.status + '）：' + text.slice(0, 160));
  const d = j.data || j.Data || j;
  const url = d.url || d.Url || d.PictureUrl || d.path || (d.File && d.File.url) || '';
  const id = d.id || d.Id || d.PictureId || (d.File && d.File.id) || '';
  if (!url && !id) throw new Error('上传返回里找不到 url/id：' + JSON.stringify(j).slice(0, 200));
  return { id, url, shrunk: !!shr.shrunk };
}

/** 新建文章（新建走 CreateNews；改稿才走 EditNews，否则报「编辑文章失败：文章不存在」） */
async function saveArticle(it, contentHtml, cover) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const data = {
    Id: '0',
    Title: it.title,
    Summary: it.summary || it.subtitle || '',
    ContentDetail: contentHtml,
    CategoryId: CATEGORY_ID,
    CreatedDatetime: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:00.000`,
    MetaKeywords: '', SeoFriendName: '', MetaDescription: (it.summary || '').slice(0, 200),
    IsAllowComments: 'true', IsAllowAcl: 'false', IsToped: 'false', Published: 'true',
    SearchKeywords: '',
    PictureUrl: cover ? (cover.url || '') : '',
    PictureId: cover ? (cover.id || '') : '',
  };
  const res = await session.http(session.SITE_HOST + '/Admin/News/CreateNews', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
    body: new URLSearchParams(data).toString(),
  });
  const text = await res.text();
  let j = {};
  try { j = JSON.parse(text); } catch (e) { throw new Error('保存返回非 JSON(' + res.status + ')：' + text.slice(0, 200)); }
  if (!j.IsSuccess) throw new Error('保存失败：' + JSON.stringify(j).slice(0, 300));
  return j;
}

/** 触发整站静态发布（异步，轮询到「远程发布完成」）——1127 抽到 lib/site-publish.js，与回补工具共用 */
const publishSite = createSitePublisher({ session, cfg: CFG, log, sleep });

// ---------------------------------------------------------------- 配图
/**
 * 取图的唯一来源=企业配图/<企业>/；并做跨企业越界校验（防止把别家的图发到本站）。
 * 1127：批次 item.images 是作者按图文一致挑好的三张，优先用它；没给才按序号轮取。
 */
function pickImages(k, it) {
  const entDir = abs(path.join('企业配图', CFG.enterprise));
  if (!fs.existsSync(entDir)) throw new Error('企业配图目录不存在：' + entDir);
  const inDir = (f) => {
    const full = path.isAbsolute(f) ? f : abs(f);
    const rel = path.relative(entDir, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('配图越界（不在 ' + entDir + ' 内）：' + full);
    if (!fs.existsSync(full)) throw new Error('配图不存在：' + full);
    return full;
  };
  const explicit = (it && Array.isArray(it.images) ? it.images : []).filter(Boolean);
  if (explicit.length) return explicit.slice(0, CFG.imagesPerArticle || 3).map(inDir);
  const files = fs.readdirSync(entDir)
    .filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f))
    .sort();
  if (!files.length) throw new Error('企业配图目录里没有可用图片：' + entDir);
  const need = CFG.imagesPerArticle || 3;
  const picked = [];
  for (let i = 0; i < need; i++) {
    const f = files[(k * need + i) % files.length];
    picked.push(inDir(f));
  }
  return picked;
}

// composeBody / absoluteImg 已抽到 lib/compose.js（1127，回补工具要按同一规则重排正文）

// ---------------------------------------------------------------- probe
async function probe() {
  const res = await session.httpFollow(session.SITE_HOST + CFG.createPath);
  const html = await res.text();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(ROOT, '临时文件', 'official_create_page_' + stamp + '.html');
  fs.writeFileSync(file, html, 'utf8');
  const inputs = [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]).slice(0, 60);
  const urls = [...new Set([...html.matchAll(/url\s*:\s*['"]([^'"]+)['"]/g)].map((m) => m[1]))].slice(0, 60);
  log('create 页 HTML 已存 ' + file + '（' + html.length + ' bytes）');
  console.log(JSON.stringify({ url: res.url, status: res.status, inputs, urls }, null, 1));
}

/** 核验列表 `POST /Admin/News/LoadNewsList`（page/rows/sort=Id&order=desc）→ rows[].StatusDesc=已上线 */
async function loadNewsList() {
  const res = await session.http(session.SITE_HOST + '/Admin/News/LoadNewsList', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
    body: new URLSearchParams({ page: '1', rows: '100', sort: 'Id', order: 'desc' }).toString(),
  });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch (e) { /* 下面统一报错 */ }
  if (!j) throw new Error('核验列表返回非 JSON(' + res.status + ')：' + text.slice(0, 160));
  const rows = j.rows || j.Rows || (Array.isArray(j) ? j : []);
  if (!Array.isArray(rows)) throw new Error('核验列表缺 rows 数组：' + JSON.stringify(j).slice(0, 200));
  return rows;
}

// ---------------------------------------------------------------- publish
async function publish() {
  if (!opt.input) throw new Error('缺少 --input <批次 JSON>');
  const s = await session.ensureSession();
  if (!s.ok) {
    throw new Error('未登录（portal=' + s.portal + '）：先跑 check / 或 browser-login.js 人工登一次'
      + (s.entry ? '（入口 ' + JSON.stringify(s.entry).slice(0, 120) + '）' : ''));
  }
  // ⚠ 0915 实测：门户会话过期时 /Admin/News/NewsList（GET）仍返回 200「文章管理」，
  //   于是 checkAdmin 判 ok:true，但所有 POST（传图/建稿）会 302 到 /AdminLogin —— 整批 10 篇白跑。
  //   门户登录态是 POST 可用的必要条件，故在这里直接拦下，别等上传时才失败。
  if (!s.portal) {
    throw new Error('门户会话已过期（portal=false）：POST 类接口（传图/建稿）会 302 到 /AdminLogin，'
      + '先重登再发文 —— runtime\\node\\node.exe publish-pipeline\\sites\\official-site\\publish.js login'
      + '（验证码图落盘、等写答案）或 browser-login.js（人工过码）');
  }

  const items = JSON.parse(fs.readFileSync(abs(opt.input), 'utf8'));

  // 发布锁：与 9876 手工触发/其它会话互斥（publock 的残锁自愈、TTL 都在库里）
  const lock = await publock.acquire(CFG.enterprise, PLATFORM, { source: 'official-site-cli', title: path.basename(opt.input) }, { log });
  if (!lock) throw new Error('拿不到 ' + CFG.enterprise + '/' + PLATFORM + ' 发布锁（有别的任务在跑），已放弃');

  // 1102 B3：编排与判定搬进 lib/run-publish.js（建稿 created / 上线 done 两态，
  // 报告在任何路径都落盘），这里只提供真实依赖。夹具用 stub 跑同一条链。
  const rf = path.join(ROOT, '临时文件', 'official_publish_' + stampStr() + '.json');
  let out;
  try {
    out = await runPublish({
      items, opt, reportFile: rf, progressFile: PROGRESS,
      enterprise: CFG.enterprise, platform: PLATFORM, log,
      deps: { pickImages, uploadImage, composeBody, absoluteImg, sleep, saveArticle, publishSite, loadNewsList },
    });
  } finally {
    lock.release();
  }

  const report = out.report;
  log('结果：上线 ' + report.ok + ' / 新建 ' + report.created + ' / 待发布 ' + report.pendingPublish
    + ' / 跳过 ' + report.skipped + ' / 失败 ' + report.fail + ' → ' + rf);
  if (out.exitCode) process.exitCode = out.exitCode;
}

function stampStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

// ---------------------------------------------------------------- main
(async () => {
  session.loadJar();
  const quit = (obj) => { console.log(JSON.stringify(obj, null, 1)); process.exit(0); };
  if (cmd === 'check') {
    quit(await session.ensureSession());
  } else if (cmd === 'login') {
    const p = await session.portalState();
    if (p.loggedIn) quit(Object.assign({ note: '门户已是登录态，无需重登' }, await session.ensureSession()));
    else quit(await session.login());
  } else if (cmd === 'probe') {
    const s = await session.ensureSession();
    if (!s.ok) throw new Error('未登录（portal=' + s.portal + '）：先跑 login / browser-login.js');
    await probe();
    process.exit(0);
  } else if (cmd === 'publish') {
    await publish();
    process.exit(0);
  } else {
    console.log('用法: node sites/official-site/publish.js check|login|probe|publish --input <json> [--skip N] [--limit N] [--dry-run] [--force]');
    process.exit(2);
  }
})().catch((e) => { console.error('FAIL ' + e.message); process.exit(1); });
