// verify_guest_visibility.js —— 发布后的「访客视角可见性」核验（collect_links.py 的配套闸门）
//
// 为什么需要它（0914 实测定论，AGENTS.md「发布管线速记」有记）：
//   作者本人登录态打开自己的博文**永远正常**（页面还标着「公开」），所以作者视角是**假阳性**。
//   判断"发布了"和"对外可见"是两件事——必须用**无 Cookie 的独立浏览器上下文**去读。
//   最典型的是微博账号级限流：博文创建成功、接口也返回 visible，但访客打开是「暂无查看权限」。
//
// 用法：
//   node verify_guest_visibility.js --batch example_b-260916 [--enterprise 示例企业B]
//   node verify_guest_visibility.js --urls "https://weibo.com/.../xxx,https://www.bilibili.com/read/cv123"
//   node verify_guest_visibility.js --batch example_b-260916 --control https://weibo.com/<uid>/<mid>   # 手工指定对照（不给就自动挑）
//   node verify_guest_visibility.js ... --require-all    # 有不可读则退出码 1（当门禁用）
//   node verify_guest_visibility.js ... --sample-per-platform 1   # 每平台只抽 N 条（默认 0＝全检，别轻易开）
//   node verify_guest_visibility.js ... --no-escalate    # 关掉「重试 → HTTP 二次 → 自动对照」升级链（回到旧行为）
//
// 判据：①落地后正文长度 > 60 字 ②页面无「暂无查看权限 / 由于博主设置 / 不存在 / 已删除」类字样。
// ⚠ **必须把「反爬验证页」与「内容不可见」分开**（0916 实测）：连续开多个页面会触发站点的
//   人机验证（百度返回「百度安全验证」），页面同样是"读不到正文"，但它**不能证明文章没发布**。
//   脚本把它归为 `antibot`（待复核），不计入不可读、也不让 --require-all 判负——否则会给用户假警报。
// ⚠ 等待时间给足（默认 9 秒）：百度百家号等站点先返回外壳、再水合正文，只等 3~5 秒会误判成空白页
//   （0916 实测：同一篇百家号 5 秒读到空白、9 秒读到完整正文）。
// ⚠ 对照的用途：**只有我们自己的链接读不到时**才需要它，用来区分「本账号受限」与「平台普遍要求登录」。
//   自己都读得到时对照是多余的（0916 就出现过对照 URL 本身失效、而目标全部可读的情形）。
//
// ── 1016 改版：把「🟡 待复核」从人工尾巴改成自动定性（用户令「1、2、3 都可以做」）──────────────
//   实测背景：近 10 天 CSDN 20 篇里 **8 篇首轮判 🟡（40%）**，凡复验过的全部转 ✅，没有一篇真是不可见
//   （0928、1013 各有一次「手工复跑转 ✅」的记录）。根因＝旧实现**篇间只睡 1.5 秒**、连开 12 条，
//   正好命中站点的连开阈值——是探针把自己跑成反爬页，不是文章有问题。三条改动：
//     ① **降触发**：篇间间隔 1.5 秒 → **8~14 秒带抖动**；撞 antibot 自动**换全新上下文重试一次**。
//     ② **HTTP 二次判定**：浏览器两次都撞验证时，改用 node 内置 fetch（无 Cookie、访客 UA）直接取 HTML——
//        服务端就回「不存在/已删除」的判 ❌；能读到本篇标题的判 ✅（注明「仅 HTTP 侧」）；仍拿不到才继续升级。
//     ③ **自动对照组定性**：还悬着的，按平台从 `progress.json` 里**自动挑一条同平台、非本批、历史发布成功**的
//        链接当对照（不用人填 URL）——对照也弹验证 ⇒ 定性「平台普遍弹验证」，结案、不进待办；
//        对照读得到而目标读不到 ⇒ 保持 🟡 待人工（这才是真信号）。
//   ⚠ **覆盖没有被砍**：默认仍逐篇全检；`--sample-per-platform` 只是留给"赶时间"的显式开关，
//     抽样＝主动放弃发现单篇不可见的能力（头条 vis15 那类事故就是这么漏的），所以默认关。
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..', '..');   // 工作空间根（本文件在 publish-pipeline/scripts/ 下）
// 0920：原来这两处写死 'D:/path/to/workspace/…'。本脚本是接线清单第⑩处——**发布收尾必跑**的访客核验，
//   换机/搬到别的盘后它会先抛 MODULE_NOT_FOUND，表现和"文章没发出去"几乎一样，属于最难查的那类假警报。
function requirePlaywright() {
  try { return require('playwright'); }
  catch (e) { return require(path.join(ROOT, 'node_modules', 'playwright')); }
}
const { chromium } = requirePlaywright();
// 浏览器：config.json 的 chromePath 是唯一正本（selfcheck 第 5 节盯它）→ 退到工作空间 chrome-win64 → 再退到 playwright 自带
function findChrome() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'publish-pipeline', 'config.json'), 'utf8'));
    if (cfg.chromePath && fs.existsSync(cfg.chromePath)) return cfg.chromePath;
  } catch (e) {}
  const local = path.join(ROOT, 'chrome-win64', 'chrome.exe');
  return fs.existsSync(local) ? local : undefined;
}
const CHROME = findChrome();
// 访客 UA：无 Cookie 但 UA 必须像真人浏览器（0920：缺省 HeadlessChrome UA 会让 CSDN 返回空壳）
const GUEST_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/203.0.113.10 Safari/537.36';
const PROGRESS = path.join(ROOT, 'publish-pipeline', 'progress.json');
const INPUT = path.join(ROOT, 'publish-pipeline', 'input');

const DENY_RE = /暂无查看权限|由于博主设置[^。]{0,30}|该微博不存在|已删除|内容不存在|抱歉[^。]{0,20}/;
// 反爬/人机验证页：读不到正文，但**不能**据此判定文章不可见
const ANTIBOT_RE = /安全验证|请输入验证码|滑动验证|访问过于频繁|verify_code|人机验证|百度安全/;
// HTTP 侧再宽一点：CSDN 的验证页标题是中英双语（1016 实跑抓到），只按中文判会漏
const STRICT_ANTIBOT_RE = /安全验证|Security Verification|请输入验证码|滑动验证|访问过于频繁|verify_code|人机验证|百度安全|captcha/i;
// ⚠ 0917 补：**失效链接页**的独立判据。头条的 404 页文案是「抱歉，你访问的内容不存在」+ 标题「404错误页」，
//   并且**4 秒后自动跳转首页**——旧实现等 9~12 秒再读，读到的是**首页**（正文几千字、无禁词）→ 判成「可读」，
//   把「文章根本打不开」报成了「可读」（0917 用户实测发现，示例企业A头条两篇全是这个假阳性）。
//   根治判据＝**看落地 URL 有没有丢掉原链接的标识 id**：页面被重定向走＝目标内容不存在。
const DEAD_TITLE_RE = /404|错误页|不存在|已删除|无法访问/;

/** 从 URL 里抽“标识 token”（长数字 id / cv 号 / a_ 文章号），用来判断落地页是否还是同一篇内容 */
function idTokens(u) {
  const s = String(u || '').split('?')[0];
  return [...new Set([...s.matchAll(/(?:cv|i)?(\d{6,})/g)].map((m) => m[1]))];
}

/** 访客可见性判决（纯函数，便于 --selftest 正反自测） */
function judge({ requestedUrl, finalUrl, title, body, wantTitle }) {
  const t = String(title || ''), b = String(body || ''), fin = String(finalUrl || '');
  if (ANTIBOT_RE.test(b) || ANTIBOT_RE.test(t)) {
    return { ok: false, antibot: true, note: '反爬/人机验证页：' + ((b.match(ANTIBOT_RE) || t.match(ANTIBOT_RE) || [''])[0]) + '（**不能**据此判定文章不可见，请隔一会儿单独复核）' };
  }
  // 1104：CSDN 等平台的访客页会在模板/JS 里带「已删除」字样（登录墙变体），而正文其实完整可见。
  //   判据降级：**正文含本篇标题且长度 >200 字**时，失效字样不足以判死 ⇒ 归 🟡 待复核（与反爬页同类，不判负）。
  const wantHead = String(wantTitle || '').slice(0, 10);
  const m = b.match(DENY_RE) || t.match(DENY_RE);
  const titleLooksReal = t && !DEAD_TITLE_RE.test(t);
  const headHit = wantHead ? (b.includes(wantHead) || t.includes(wantHead)) : titleLooksReal;
  if (m && headHit && b.length > 200) {
    return { ok: false, antibot: true, note: '页面含失效字样「' + m[0] + '」但标题是正常文章标题、正文 ' + b.length + ' 字（疑登录墙/模板文案，不能据此判死，待复核）' };
  }
  if (m) return { ok: false, antibot: false, note: '页面提示：' + m[0] };
  if (DEAD_TITLE_RE.test(t)) return { ok: false, antibot: false, note: '落地标题=「' + t.slice(0, 20) + '」（失效/错误页）' };
  const toks = idTokens(requestedUrl);
  const lost = toks.filter((k) => !fin.includes(k));
  if (lost.length) {
    // 规范化跳转（如 B站 /read/cv123 → /opus/<opusId>）是**正常的**：只要落地页正文里能读到本篇标题就算可读。
    const want = String(wantTitle || '').slice(0, 10);
    if (want && (b.includes(want) || t.includes(want))) {
      return { ok: true, antibot: false, note: '已规范化跳转（' + fin.slice(0, 60) + '），正文含本篇标题' };
    }
    // 跳到站点根/浅路径（如首页）＝原文不存在
    let p = '';
    try { p = new URL(fin).pathname; } catch (e) { p = fin; }
    if (p === '' || p === '/') {
      return { ok: false, antibot: false, note: '落地被重定向到站点首页（丢了 id ' + lost[0] + '）→ 原文不存在：' + fin.slice(0, 60) };
    }
    return { ok: false, antibot: true, note: '已跳转到另一地址、无法确认是同一篇（丢了 id ' + lost[0] + '）：' + fin.slice(0, 70) };
  }
  if (b.length <= 60) return { ok: false, antibot: false, note: '落地正文仅 ' + b.length + ' 字（空白/外壳页）' };
  return { ok: true, antibot: false, note: '' };
}

/**
 * 升级链的收口判决（纯函数，`--selftest` 逐条正反自测——**没被自测过的分支等于没有分支**）。
 * @param attempts 浏览器侧的判定序列（首轮 + 可选的重试）
 * @param http     HTTP 二次判定结果（可缺省）：{verdict:'readable'|'dead'|'antibot'|'unknown'|'error', note}
 * @param control  对照组结果（可缺省）：{ok:boolean, antibot:boolean, note}
 */
function escalate({ attempts, http, control }) {
  const list = (attempts || []).filter(Boolean);
  const hit = list.find((a) => a.ok) || null;
  if (hit) return { ...hit, resolved: 'browser' };
  const dead = list.find((a) => !a.ok && !a.antibot);
  if (dead) return { ...dead, resolved: 'browser' };
  // 到这里＝浏览器侧全是 🟡（或一次都没成功）
  if (http && http.verdict === 'readable') {
    return { ok: true, antibot: false, resolved: 'http', note: '浏览器侧弹验证，但 HTTP 直取能读到本篇正文（' + (http.note || '') + '）' };
  }
  if (http && http.verdict === 'dead') {
    return { ok: false, antibot: false, resolved: 'http', note: 'HTTP 直取即判失效：' + (http.note || '') };
  }
  if (control && control.ok) {
    // 对照读得到、目标读不到 ⇒ 不是平台普遍弹验证，这条得留给人
    return { ok: false, antibot: true, resolved: 'control-target', note: (list[0] && list[0].note || '反爬页') + '｜对照（同平台历史稿）读得到 ⇒ **本篇仍需人工复核**' };
  }
  if (control && control.antibot) {
    return { ok: false, antibot: false, platformWide: true, resolved: 'control-platform', note: '已定性＝平台普遍弹验证（对照同弹，非本篇问题），不计待办' };
  }
  if (control) {
    return { ok: false, antibot: true, resolved: 'control-unknown', note: (list[0] && list[0].note || '反爬页') + '｜对照也读不到正文（' + (control.note || '对照链接可能已失效') + '）⇒ 保持待复核' };
  }
  return { ok: false, antibot: true, resolved: 'unresolved', note: (list[0] && list[0].note || '反爬页') + '（未做对照，无法定性）' };
}

// 有对外公开文章页的平台（草稿型/后台型平台不在此列，见 collect_links.py 的对照表）
const PUBLIC_PLATFORMS = ['baijiahao', 'bilibili', 'weibo', 'csdn', 'sohu', 'zhihu', 'toutiao', 'xiaohongshu', 'douyin', 'kuaishou'];
const NAMES = { weixin: '微信公众号', baijiahao: '百家号', bilibili: 'B站专栏', weibo: '微博', toutiao: '今日头条',
  csdn: 'CSDN', sohu: '搜狐号', zhihu: '知乎', shunqi: '顺企网', yidian: '一点号', netease: '网易号',
  xiaohongshu: '小红书', kuaishou: '快手图文', douyin: '抖音图文', channels: '视频号图文' };

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true) : def;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 篇间间隔：旧值 1.5 秒是**触发反爬的主因**（1016 实测 CSDN 首轮 🟡 率 40%），改成 8~14 秒带抖动
function gapMs() {
  const lo = Number(arg('gap-min', 8000)), hi = Number(arg('gap-max', 14000));
  return Math.round(lo + Math.random() * Math.max(0, hi - lo));
}

function targetsFromBatch(batch, ent) {
  const files = fs.readdirSync(INPUT).filter((f) => f.startsWith(batch) && f.endsWith('.json'));
  const prog = JSON.parse(fs.readFileSync(PROGRESS, 'utf8'));
  const seen = new Set(), out = [];
  for (const f of files) {
    for (const it of JSON.parse(fs.readFileSync(path.join(INPUT, f), 'utf8'))) {
      const e = it.enterprise || '';
      if (ent && e !== ent) continue;
      for (const p of it.platforms || []) {
        if (!PUBLIC_PLATFORMS.includes(p)) continue;
        const k = `${e}:${it.id}:${p}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const rec = prog[k];
        if (rec && rec.mode === 'publish' && rec.url) out.push({ platform: p, enterprise: e, id: it.id, title: it.title, url: rec.url });
      }
    }
  }
  return out;
}

/** `--urls` 模式下没有平台字段，但自动对照要按平台去 progress.json 挑历史稿——按域名反推（1016 补） */
const HOST_PLATFORM = [
  [/blog\.csdn\.net|csdn\.net/i, 'csdn'],
  [/baijiahao\.baidu\.com/i, 'baijiahao'],
  [/(^|\/\/)(www\.)?sohu\.com/i, 'sohu'],
  [/toutiao\.com/i, 'toutiao'],
  [/zhihu\.com/i, 'zhihu'],
  [/weibo\.com|weibo\.cn/i, 'weibo'],
  [/bilibili\.com/i, 'bilibili'],
  [/xiaohongshu\.com/i, 'xiaohongshu'],
  [/(douyin|iesdouyin)\.com/i, 'douyin'],
  [/kuaishou\.com/i, 'kuaishou'],
];
function inferPlatform(url) {
  for (const [re, p] of HOST_PLATFORM) { try { if (re.test(String(url))) return p; } catch (e) {} }
  return '?';
}

/** 自动挑对照：同平台、同企业、**不属于本轮在验的这批**、历史 mode=publish 且有 url 的最近一条
 *  ⚠ 1016 实测缺口：`--urls` 模式没有 id 字段，只按 id 排除会**挑到本轮正在验的那篇当对照**＝自己证明自己
 *    （两篇都弹验证时会把「循环」报成「平台普遍弹验证」）。所以排除条件＝id 集合 ∪ 本轮 URL 集合。 */
function pickControl(platform, enterprise, batchIds, checkedUrls) {
  let prog;
  try { prog = JSON.parse(fs.readFileSync(PROGRESS, 'utf8')); } catch (e) { return null; }
  const norm = (u) => String(u || '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  const cands = [];
  for (const [k, v] of Object.entries(prog)) {
    if (!v || v.mode !== 'publish' || !v.url) continue;
    const parts = k.split(':');
    if (parts.length < 3) continue;
    const [ent, id, pf] = [parts[0], parts.slice(1, -1).join(':'), parts[parts.length - 1]];
    if (pf !== platform) continue;
    if (enterprise && ent !== enterprise) continue;
    if (batchIds.has(id)) continue;                       // 本批的稿子不能当自己的对照
    if (checkedUrls && checkedUrls.has(norm(v.url))) continue;   // 本轮正在验的那篇也不能当对照（--urls 模式无 id）
    if (!/^https?:/.test(v.url)) continue;
    if (/cgi-bin\/appmsg|cp\.kuaishou\.com|mp\.weixin/.test(v.url)) continue;   // 后台/草稿页不是对外链接
    cands.push({ url: v.url, ts: v.ts || 0, key: k });
  }
  cands.sort((a, b) => b.ts - a.ts);
  return cands[0] || null;
}

/** 开一个全新无 Cookie 上下文读一遍（真实浏览器指纹；匿名 curl 会被站点 302/432，说明不了问题） */
async function readOnce(browser, url, wantTitle, wait) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN', userAgent: GUEST_UA });
  try {
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(wait);
    const finalUrl = page.url();
    const title = (await page.title()).trim();
    const body = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));
    const v = judge({ requestedUrl: url, finalUrl, title, body, wantTitle });
    return { ...v, title, readLen: body.length, finalUrl };
  } catch (e) {
    return { ok: false, antibot: true, note: 'ERR ' + String(e.message || e).split('\n')[0].slice(0, 80), title: '', readLen: 0, finalUrl: '' };
  } finally {
    await ctx.close();
  }
}

/**
 * HTTP 直取的分类（纯函数，`--selftest` 离线自测——1016 实跑抓到过一次顺序错：
 *   CSDN 的验证页 HTTP 200、标题「请进行安全验证(Security Verification)」，但页面里同时带
 *   「抱歉」类字样 → 先查禁词就会把**验证页**判成「内容失效」＝假阴性（比假阳性更糟，会去改本该正常的稿）。
 *   定论＝**反爬判据必须先于失效判据**，和浏览器侧 `judge()` 的次序保持一致。）
 */
function classifyHttp({ status, finalUrl, html, wantTitle }) {
  const raw = String(html || '');
  const tm = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = tm ? tm[1].replace(/\s+/g, ' ').trim() : '';
  const flat = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const st = Number(status) || 0;
  const head = title + ' ' + flat.slice(0, 600);
  if (STRICT_ANTIBOT_RE.test(head)) return { verdict: 'antibot', note: 'HTTP ' + st + '、验证页（' + (title || flat.slice(0, 24)) + '）' };
  if (st === 404 || st === 410) return { verdict: 'dead', note: 'HTTP ' + st };
  if (DEAD_TITLE_RE.test(title)) return { verdict: 'dead', note: 'HTTP ' + st + '、标题=「' + title.slice(0, 24) + '」' };
  if (DENY_RE.test(flat.slice(0, 400))) return { verdict: 'dead', note: 'HTTP ' + st + '、正文前 400 字含失效字样' };
  const want = String(wantTitle || '').slice(0, 12);
  if (st === 200 && want && flat.includes(want)) return { verdict: 'readable', note: 'HTTP ' + st + '、含标题片段、正文 ' + flat.length + ' 字' };
  if (st === 200 && flat.length > 3000) return { verdict: 'readable', note: 'HTTP ' + st + '、正文 ' + flat.length + ' 字（未含标题片段，按长度放行）' };
  return { verdict: 'unknown', note: 'HTTP ' + st + '、去标签后仅 ' + flat.length + ' 字（服务端渲染不足，不作判定）' };
}

/** HTTP 二次判定（无浏览器、无 Cookie）：只用来在「浏览器弹验证」时补一次证据，拿不到就如实报 unknown */
async function httpProbe(url, wantTitle) {
  let res, html;
  try {
    res = await fetch(url, { redirect: 'follow', headers: {
      'User-Agent': GUEST_UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    }, signal: AbortSignal.timeout(25000) });
  } catch (e) {
    return { verdict: 'error', note: 'fetch 失败：' + String(e.message || e).slice(0, 60) };
  }
  html = await res.text().catch(() => '');
  return classifyHttp({ status: res.status, finalUrl: res.url, html, wantTitle });
}

(async () => {
  // --selftest：纯函数判据的正反自测（不联网，秒级返回）
  if (arg('selftest', false)) {
    const CASES = [
      ['正常文章页', { requestedUrl: 'https://www.toutiao.com/article/7685905766963823114/', finalUrl: 'https://www.toutiao.com/article/7685905766963823114/?wid=1', title: '客户把我们的说明书拍给AI - 今日头条', body: 'x'.repeat(2000) }, { ok: true }],
      ['0917 事故：404 页 + 后来跳回首页（落地丢了 id）', { requestedUrl: 'https://www.toutiao.com/article/7686287426146435636/', finalUrl: 'https://www.toutiao.com/', title: '今日头条', body: '推荐 北京 视频 财经 '.repeat(60) }, { ok: false }],
      ['0917 事故前半段：还在 404 页', { requestedUrl: 'https://www.toutiao.com/article/7686287426146435636/', finalUrl: 'https://www.toutiao.com/article/7686287426146435636/?wid=1789611636261', title: '404错误页', body: '抱歉，你访问的内容不存在 3 秒后将自动跳转至今日头条首页' }, { ok: false }],
      ['空白外壳页（id 还在但读不到正文）', { requestedUrl: 'https://www.toutiao.com/item/7686287426146435636/', finalUrl: 'https://www.toutiao.com/item/7686287426146435636/', title: '', body: '' }, { ok: false }],
      ['反爬页（待复核，不算不可读也不判负）', { requestedUrl: 'https://baijiahao.baidu.com/s?id=1', finalUrl: 'https://baijiahao.baidu.com/s?id=1', title: '百度安全验证', body: '百度安全验证 请完成下方验证' }, { ok: false, antibot: true }],
      ['微博被限（暂无查看权限）', { requestedUrl: 'https://weibo.com/1/Abc123', finalUrl: 'https://weibo.com/1/Abc123', title: '', body: '暂无查看权限，由于博主设置，该内容暂不可见'.repeat(5) }, { ok: false, antibot: false }],
      ['无 id 的普通页（不该被重定向判据误伤）', { requestedUrl: 'https://mp.sohu.com/x', finalUrl: 'https://mp.sohu.com/x', title: '标题', body: 'y'.repeat(500) }, { ok: true }],
      ['B站规范化跳转 /read/cv→/opus（正文含本篇标题＝正常）', { requestedUrl: 'https://www.bilibili.com/read/cv53041173', finalUrl: 'https://www.bilibili.com/opus/1248826294699819008', title: '我拿 AI 给公司做了份入职培训材料 - 哔哩哔哩', body: '我拿 AI 给公司做了份入职培训材料，它顺手暴露了三个内部矛盾'.repeat(20), wantTitle: '我拿 AI 给公司做了份入职培训材料，它顺手暴露了三个内部矛盾' }, { ok: true }],
      ['跳到别的深层页且读不到本篇标题＝无法确认（待复核，不判负）', { requestedUrl: 'https://www.toutiao.com/article/7686287426146435636/', finalUrl: 'https://www.toutiao.com/article/9999999999999999999/', title: '别的文章 - 今日头条', body: 'z'.repeat(900), wantTitle: '我们在 AI 里的价格形象' }, { ok: false, antibot: true }],
    ];
    let pass = 0;
    for (const [name, input, want] of CASES) {
      const got = judge(input);
      const good = got.ok === want.ok && (want.antibot === undefined || got.antibot === want.antibot);
      if (good) pass++;
      console.log((good ? '✅' : '❌') + ' ' + name + ' → ok=' + got.ok + ' antibot=' + got.antibot + (good ? '' : '（期望 ok=' + want.ok + ' antibot=' + want.antibot + '）'));
    }
    console.log('\njudge：' + pass + '/' + CASES.length + ' 通过');

    // escalate（1016 新增的升级链收口）——每条都配正反例，尤其「别把真不可见洗成没问题」
    const A = (o) => ({ ok: o.ok, antibot: !!o.antibot, note: o.note || '' });
    const BOT = A({ antibot: true, note: '反爬页' });
    const E_CASES = [
      ['首轮就 ✅ → 直接用，不升级', { attempts: [A({ ok: true })] }, { ok: true, resolved: 'browser' }],
      ['首轮 ❌ 真不可见 → 不许被后续证据洗白', { attempts: [A({ ok: false, note: '页面提示：暂无查看权限' })], http: { verdict: 'readable' }, control: { ok: true } }, { ok: false, resolved: 'browser' }],
      ['两次都 🟡 + HTTP 读到正文 → 判 ✅（注明仅 HTTP 侧）', { attempts: [BOT, BOT], http: { verdict: 'readable', note: 'HTTP 200' } }, { ok: true, resolved: 'http' }],
      ['两次都 🟡 + HTTP 判失效 → 判 ❌', { attempts: [BOT, BOT], http: { verdict: 'dead', note: 'HTTP 404' } }, { ok: false, resolved: 'http' }],
      ['两次都 🟡 + HTTP 不确定 + 对照 ✅ → 保持 🟡 待人工（真信号，不许结案）', { attempts: [BOT, BOT], http: { verdict: 'unknown' }, control: { ok: true } }, { ok: false, antibot: true, resolved: 'control-target' }],
      ['两次都 🟡 + 对照也 🟡 → 定性「平台普遍弹验证」，不计待办', { attempts: [BOT, BOT], http: { verdict: 'antibot' }, control: { antibot: true } }, { ok: false, antibot: false, platformWide: true, resolved: 'control-platform' }],
      ['对照链接本身失效（既非 ok 也非 antibot）→ 不许定性成平台问题，保持 🟡', { attempts: [BOT], control: { ok: false, antibot: false, note: '对照也读不到' } }, { ok: false, antibot: true, resolved: 'control-unknown' }],
      ['没做对照 → 如实 unresolved，不猜', { attempts: [BOT] }, { ok: false, antibot: true, resolved: 'unresolved' }],
    ];
    let epass = 0;
    for (const [name, input, want] of E_CASES) {
      const got = escalate(input);
      const good = got.ok === want.ok && got.resolved === want.resolved
        && (want.antibot === undefined || got.antibot === want.antibot)
        && (want.platformWide === undefined || !!got.platformWide === !!want.platformWide);
      if (good) epass++;
      console.log((good ? '✅' : '❌') + ' ' + name + ' → ok=' + got.ok + ' antibot=' + got.antibot + ' resolved=' + got.resolved + (good ? '' : '（期望 ' + JSON.stringify(want) + '）'));
    }
    console.log('\nescalate：' + epass + '/' + E_CASES.length + ' 通过');

    // classifyHttp（1016 实跑抓到的顺序 bug 就靠这组盯住：验证页**不许**判成内容失效）
    const H_CASES = [
      ['1016 实跑 bug：HTTP 200 的 CSDN 中英双语验证页（页面里带「抱歉」）→ 必须 antibot', { status: 200, html: '<title>请进行安全验证(Security Verification)</title><body>抱歉，请完成验证后继续访问 很抱歉</body>', wantTitle: '中文问句里切出三类词' }, 'antibot'],
      ['真 404 → dead', { status: 404, html: '<title>404</title><body>not found</body>' }, 'dead'],
      ['200 但标题是错误页 → dead', { status: 200, html: '<title>404错误页</title><body>内容不存在</body>' }, 'dead'],
      ['200 且正文含本篇标题片段 → readable', { status: 200, html: '<title>文章页</title><body>' + '前'.repeat(200) + '中文问句里切出三类词的完整正文' + '后'.repeat(200) + '</body>', wantTitle: '中文问句里切出三类词' }, 'readable'],
      ['200 但服务端只回壳（既非验证也非失效）→ unknown，不替站点下结论', { status: 200, html: '<title>CSDN</title><body>导航 首页</body>' }, 'unknown'],
    ];
    let hpass = 0;
    for (const [name, input, want] of H_CASES) {
      const got = classifyHttp(input);
      const good = got.verdict === want;
      if (good) hpass++;
      console.log((good ? '✅' : '❌') + ' ' + name + ' → ' + got.verdict + (good ? '' : '（期望 ' + want + '）'));
    }
    console.log('\nclassifyHttp：' + hpass + '/' + H_CASES.length + ' 通过');
    const all = pass === CASES.length && epass === E_CASES.length && hpass === H_CASES.length;
    process.exit(all ? 0 : 1);
  }

  const wait = Number(arg('wait', 9000));
  const batch = arg('batch', null);
  const urlsArg = arg('urls', null);
  const ESCALATE = !arg('no-escalate', false);
  let targets = [];
  if (urlsArg) {
    // 1008 踩到：`--urls "A" "B"`（空格多参数）只有 A 被消费、B 静默丢弃＝看着 1/1 其实漏验。
    // 正确用法＝单参数逗号分隔；出现被丢弃的后续参数时显式告警，别让它静默。
    const _ai = process.argv.indexOf('--urls');
    if (_ai >= 0 && process.argv[_ai + 2] && !String(process.argv[_ai + 2]).startsWith('--')) {
      console.error('⚠ --urls 只消费了第一个参数，后面的参数被忽略——多 URL 请用逗号分隔在同一个参数里（--urls "A,B"）');
    }
    targets = String(urlsArg).split(',').map((u) => { const uu = u.trim(); return { platform: inferPlatform(uu), title: '', url: uu }; }).filter((t) => t.url);
  } else if (batch) {
    targets = targetsFromBatch(String(batch), arg('enterprise', null));
  } else {
    console.error('用法：node verify_guest_visibility.js --batch <批次名> | --urls <逗号分隔 URL>');
    process.exit(2);
  }
  if (!targets.length) {
    console.error('没有可核验的公开链接（批次里可能全是草稿/后台型平台）');
    process.exit(2);
  }
  // 抽样开关（默认 0＝全检）。开它＝主动放弃发现单篇不可见，只在赶时间时用，且会在输出里显式报丢了几个目标
  const perPlat = Number(arg('sample-per-platform', 0));
  if (perPlat > 0) {
    const byP = new Map(), keep = [];
    for (const t of targets) {
      const n = byP.get(t.platform) || 0;
      if (n < perPlat) keep.push(t);
      byP.set(t.platform, n + 1);
    }
    console.log('⚠ --sample-per-platform ' + perPlat + '：目标 ' + targets.length + ' → 只检 ' + keep.length + '，**其余 ' + (targets.length - keep.length) + ' 篇未验**（抽样＝放弃发现单篇不可见）');
    targets = keep;
  }
  const batchIds = new Set(targets.map((t) => t.id).filter(Boolean));
  const checkedUrls = new Set(targets.map((t) => t.url).filter(Boolean));   // --urls 模式没有 id，靠 URL 排除自证
  const manualControl = arg('control', null);

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const results = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const attempts = [];
    attempts.push(await readOnce(browser, t.url, t.title, wait));
    let v = attempts[0];
    // ① 撞 antibot → 换全新上下文重试一次（0928/1013 的「手工复跑转 ✅」内置化）
    if (ESCALATE && v.antibot) {
      await sleep(gapMs() + 6000);
      attempts.push(await readOnce(browser, t.url, t.title, wait));
      v = attempts[attempts.length - 1];
    }
    results.push({ ...t, attempts, ok: v.ok, antibot: v.antibot, note: v.note, title: v.title, readLen: v.readLen, finalUrl: v.finalUrl, http: null, control: null });
    const tag = v.ok ? '✅ 可读' : (v.antibot ? '🟡 待复核' : '❌ 不可读');
    console.log(`${tag} | ${(NAMES[t.platform] || t.platform).padEnd(8)} | ${(t.title || '').slice(0, 34).padEnd(34)} | ${v.note || (v.title || '').slice(0, 40)}` + (attempts.length > 1 ? '（已重试）' : ''));
    if (i < targets.length - 1) await sleep(gapMs());   // 旧值固定 1500ms＝连开触发反爬的主因
  }

  // ② HTTP 二次判定（还悬着的才做，省得给正常篇目多加噪声）
  const pending = results.filter((r) => ESCALATE && !r.ok && r.antibot);
  for (const r of pending) {
    r.http = await httpProbe(r.url, r.title);
    await sleep(1500);
  }

  // ③ 自动对照组：按平台各跑一次（同平台多篇共用一个对照，避免连开）
  const still = pending.filter((r) => !(r.http && (r.http.verdict === 'readable' || r.http.verdict === 'dead')));
  const controlByPlatform = new Map();
  for (const r of still) {
    if (controlByPlatform.has(r.platform)) continue;
    let c = null;
    const url = (manualControl && manualControl !== true) ? String(manualControl) : null;
    const src = url ? { url, key: '--control' } : (r.platform !== '?' ? pickControl(r.platform, r.enterprise, batchIds, checkedUrls) : null);
    if (src) {
      await sleep(gapMs());
      const cv = await readOnce(browser, src.url, '', wait);
      c = { url: src.url, ok: cv.ok, antibot: cv.antibot, note: cv.note };
      console.log('   对照[' + (NAMES[r.platform] || r.platform) + '] ' + (c.ok ? '✅ 读得到' : c.antibot ? '🟡 也弹验证' : '❌ 读不到') + ' ← ' + String(src.url).slice(0, 64));
    } else {
      console.log('   对照[' + (NAMES[r.platform] || r.platform) + '] 无可用对照（progress.json 里没有该平台、非本批的历史发布链接）');
    }
    controlByPlatform.set(r.platform, c);
  }
  await browser.close();

  // 收口：把三条证据合成最终判决
  let platWide = 0;
  for (const r of results) {
    const fin = escalate({ attempts: r.attempts, http: r.http, control: r.platform === '?' ? null : (controlByPlatform.has(r.platform) ? controlByPlatform.get(r.platform) : null) });
    Object.assign(r, { ok: fin.ok, antibot: fin.antibot, note: fin.note, resolved: fin.resolved, platformWide: !!fin.platformWide });
    if (r.platformWide) platWide++;
  }

  const bad = results.filter((r) => !r.ok && !r.antibot && !r.platformWide);
  const rehab = results.filter((r) => r.antibot);
  console.log(`\n可读 ${results.filter((r) => r.ok).length}/${results.length}`
    + (rehab.length ? `，🟡 待人工 ${rehab.length}` : '')
    + (platWide ? `，⚪ 已定性为「平台普遍弹验证」${platWide}（不计待办）` : '')
    + (bad.length ? `，❌ 不可读 ${bad.length}` : ''));
  const bySrc = {};
  for (const r of results) bySrc[r.resolved || 'browser'] = (bySrc[r.resolved || 'browser'] || 0) + 1;
  console.log('判定来源分布：' + Object.entries(bySrc).map(([k, v]) => `${k}=${v}`).join(' '));
  if (bad.length) {
    for (const r of bad) console.log('  ❌ ' + (NAMES[r.platform] || r.platform) + ' | ' + (r.title || '').slice(0, 30) + ' | ' + r.note);
    if (!ESCALATE) console.log('（--no-escalate：未跑重试/HTTP/对照；旧行为）');
    if (arg('require-all', false)) process.exit(1);
  }
})();
