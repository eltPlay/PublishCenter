// shunqi.v4.js —— 顺企网(cp.11467.com) B2B 双通道适配器(2026-09-02)
// 两个发布通道(由 item.shunqiType 决定,默认 'product'):
//   'product' 发布产品:点会员中心「发布产品」→ 点「读取模板」×2(关键词/参数模板由用户在平台侧配置)
//             → 填标题 → 传企业配图(3-5张槽位) → 填内容介绍 → 点「立即发布」
//   'news'    发布新闻:点会员中心「发布新闻」→ 填文章标题 → (可选)传图 → 填新闻内容 → 点发布
// 设计要点:
//   - 表单 URL 不硬编码:从会员中心菜单按文字「发布产品/发布新闻」导航(菜单入口见用户 0902 截图)
//   - 编辑器三策略自适应:KindEditor iframe → contenteditable → textarea
//   - 提交弹窗自动接受并回传文案(B2B 站惯用 alert 反馈发布结果)
//   - draft 模式=填表不提交、不传图(安全验证表单;发布产品无草稿箱概念)
//   - 站点对裸 HTTP 429 限流(0902 实测),全程浏览器单线程+人类化节奏
// 红线提醒(平台页面原文):内容不可带手机号/微信/电话,多次违规禁止;图片不可含二维码/联系方式
const path = require('path');
const fs = require('fs');
const { sleep, humanType } = require('../lib/helpers');
// 1102 B1：提交后「哪一行才是刚提交的」不再靠标题找第一行——先快照列表 ID，再只认新增。
const shunqiVerify = require('../lib/shunqi-verify');
const shunqiPublic = require('../lib/shunqi-public');
const state = require('../lib/state.js');   // 1112 定、1113 重接：额度类拒收要在现场定性（quotaLike），别让它落到「审核时滞→blocked 终态」

const MEMBER_URL = 'https://cp.11467.com/home/personal/index';  // 会员中心(含 发布产品/发布新闻 菜单)
const PRODUCT_URL = 'https://cp.11467.com/home/product/product_add';  // 发布产品表单(0902 踩点实测)
const PRODUCT_LIST_URL = 'https://cp.11467.com/home/product/index';   // 产品列表(发布成功与否的实搜核验)
const NEWS_URL = 'https://cp.11467.com/home/personal/news_add';       // 发布新闻表单(0902 踩点实测)
const NEWS_LIST_URL = 'https://cp.11467.com/home/personal/news';      // 新闻列表(新闻发布核验)
// 0922 M0：原来写死 D:/path/to/workspace/临时文件 —— 15 个适配器里只有这一个写死（其余走 __dirname），
//   副本里会把截图落到老工作空间。改由根解析器给。
const SHOT_DIR = require('../lib/wsroot').TMP;
const NEWS_MAX_TITLE = 60;
const PROD_MAX_TITLE = 30;   // 产品标题建议 15-25 字
const PRODUCT_IMAGES_MAX = 5; // 平台提示 3-5 张最佳
// 合作区域城市池(一线+新一线,0904 示例企业A专属需求:每篇轮换,勿固定一城;其他企业保留各自模板值)
const COOP_CITIES = ['北京', '上海', '广州', '深圳', '成都', '杭州', '重庆', '武汉', '西安', '苏州', '南京', '长沙', '天津', '郑州', '东莞', '青岛', '宁波', '合肥', '佛山'];
// 0924：城市池可按 item 指定（pool）——顺企网的「合作区域」参数要落在企业真实服务范围内，
//   全国池（COOP_CITIES）只适合示例企业A那类全国交付的业务，珠三角企业必须换池，否则会把「合作区域」
//   写成不服务的城市。
// 1203：正文插图的 URL 形态——必须保持平台返回的**协议相对**写法（`//img.11467.com/...`）。
// 为什么：写成 `https://...` 服务端会当外链送「转存」，12-03 实测转存链路退化 ⇒ 正文 img 被改成
// `lazy.gif` 占位（无 data-src）⇒ 前台 0 图；协议相对被当站内图原样入库，回读 3/3。
// 抽成纯函数是为了给它配回归（工具脚本/test_shunqi_inline_url_form.js）。
function toInlineUrl(u) {
  const s = String(u == null ? '' : u).trim();
  if (!s) return '';
  return s.startsWith('//') ? s : '//' + s.replace(/^https?:\/\//i, '');
}

function coopCityFor(itemId, cityOverride, pool, title) {
  if (cityOverride) return cityOverride;
  const list = (Array.isArray(pool) && pool.length) ? pool : COOP_CITIES;
  // 0929 示例企业D实锤修正：标题含池内城市词时，合作区域必须＝标题城市（先按标题出现位置取最前的）。
  //   哈希轮换与创作端标题地域轮换是两条独立线，珠三角企业池小 → 四分之三错配（标题广州、区域佛山）。
  //   标题不含池内城市词时维持哈希轮换。
  // 1105 补注：原注「示例企业A全国池标题无城市词，行为不变」已失真——1104 批起示例企业A标题大量带
  //   东莞/深圳/广州/佛山，会走上面「区域＝标题城市」那条分支（0929 修正想要的正是这个）。
  //   逻辑没改：要改的是标题里的城市必须落在该企业自己的池内（示例企业A＝COOP_CITIES 全国池）。
  const t = String(title || '');
  let best = null, bestPos = -1;
  for (const c of list) { const p = t.indexOf(c); if (p >= 0 && (bestPos < 0 || p < bestPos)) { best = c; bestPos = p; } }
  if (best) return best;
  let h = 0;
  for (const ch of String(itemId || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return list[h % list.length];
}

// 0929 珠海事故：#getinfo 出参数行比固定 sleep(2000) 慢时，覆写找不到「区域」参数位、
//   静默落成模板默认值（实测有篇存成「珠海」，池外城市）。覆写改为轮询重试（4×2s）。
async function setCoopCity(page, city) {
  for (let tryI = 0; tryI < 4; tryI++) {
    const ok = await page.evaluate((c) => {
      for (let i = 1; i <= 3; i++) {
        const ne = document.querySelector('input[name="n' + i + '"]');
        if (ne && /区域/.test(ne.value || '')) {
          const ve = document.querySelector('input[name="v' + i + '"]');
          if (ve) { ve.value = c; ve.dispatchEvent(new Event('input', { bubbles: true })); ve.dispatchEvent(new Event('change', { bubbles: true })); return true; }
        }
      }
      return false;
    }, city).catch(() => false);
    if (ok) return true;
    await sleep(2000);
  }
  return false;
}

function checkLogin(url) {
  return !/home\/login|\/login\/|login\.htm/i.test(url || '');
}

// 账号身份断言（1028）：同一执照下多个店铺各占一个企业位，profile 一旦配错会把稿发到别人店里，
// 而发布流程本身不会报错。基线＝auth-state/shunqi-quota.json 的 shopId（由 shunqi-quota.js 扫描写入）。
// 账号位（enterprise-aliases.json）缺基线＝直接拒绝；非账号位只告警（存量账号不因没扫过而停摆）。
const QUOTA_FILE = path.join(__dirname, '..', 'auth-state', 'shunqi-quota.json');
function expectedShopId(ent) {
  try {
    const j = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8'));
    const a = (j.accounts || {})[ent] || {};
    return a.shopId || null;
  } catch (_) { return null; }
}
// 1103 优化③：同进程内同账号的身份核对结果缓存 30 分钟——原来每发一篇都 goto 会员中心
// 重新读一次店铺 ID（约 3-5 秒/篇的固定开销）；同批次进程内 profile 不会中途换号，
// 重复核对是纯浪费。失败（throw）不缓存，只缓存核对通过的时刻。
const shopVerifiedAt = new Map();
const SHOP_VERIFY_TTL = 30 * 60 * 1000;
async function assertShop(page, item, log) {
  const ent = String(item.enterprise || '');
  const lastOk = shopVerifiedAt.get(ent) || 0;
  if (Date.now() - lastOk < SHOP_VERIFY_TTL) {
    log('  账号身份核对跳过（本进程内 ' + ent + ' 30 分钟内已核对通过）');
    return;
  }
  const exp = expectedShopId(ent);
  if (!exp) {
    const alias = require('../lib/enterprise-alias');
    if (alias.isAlias(ent)) {
      throw new Error('账号位 ' + ent + ' 没有店铺 ID 基线：先跑 runtime\\node\\node.exe publish-pipeline\\scripts\\shunqi-quota.js --ent ' + ent + '，再发布（防发错店）');
    }
    log('  ⚠ 未登记店铺 ID 基线，跳过账号身份断言（非账号位企业）');
    return;
  }
  // 1111 取证改造（1113 重接，与 1103 缓存共存：缓存只省「已核对通过」的重复 goto，失败路径照走现场定性）：
  //   旧写法把 goto 失败静默吞掉（.catch(()=>{})），然后在**上一个页面**读文本，必然读不到【ID:…】，
  //   却只抛一句「无法读取当前店铺 ID」——分不清「停在表单页/空白页」「被弹到登录页」「页面改版没这段文本」。
  //   1109/1110 两批 29 条就是这么挂住的：retry 到 23 次，日志里一个线索都没有。
  //   现在带上：goto 结果、实际落地 URL、文本长度、有无登录字样、前 160 字原文。
  let gotoErr = '';
  await page.goto(MEMBER_URL, { waitUntil: 'domcontentloaded', timeout: 45000 })
    .catch((e) => { gotoErr = String(e && e.message || e).slice(0, 90); });
  await sleep(2500);
  const read = await page.evaluate(() => {
    const t = document.body ? document.body.innerText : '';
    return { url: location.href, head: t.slice(0, 3000), full: t, len: t.length };
  }).catch(() => null);
  if (gotoErr) log('  ⚠ 会员中心 goto 失败：' + gotoErr + '（现停在 ' + (read ? read.url : '页面已断开') + '）');
  if (!read) {
    throw new Error('无法读取会员中心文本（页面/上下文已断开）——拒绝发布｜期望店铺 ' + exp + '（' + ent + '）'
      + (gotoErr ? '｜goto=' + gotoErr : ''));
  }
  let m = String(read.head).match(/【ID:(\d+)】/);
  if (!m) {
    const fm = String(read.full).match(/【ID:(\d+)】/);
    if (fm) {
      m = fm;
      log('  ⚠ 前 3000 字里没有【ID:…】，全文第 ' + read.full.indexOf(fm[0]) + ' 字才出现'
        + '（顶部横幅变长就会这样，已按全文取值继续核身份）');
    }
  }
  if (!m) {
    const loginish = /扫码登录|请登录|手机号登录|验证码|账号密码|登录已失效|会话已过期/.test(String(read.full));
    throw new Error('无法读取当前店铺 ID（会员中心文本里没有【ID:…】）——拒绝发布'
      + '｜期望 ' + exp + '（' + ent + '）'
      + '｜落地 ' + read.url + '｜文本 ' + read.len + ' 字'
      + '｜' + (loginish ? '页面出现登录字样＝登录态失效，需人工重新授权' : '未见登录字样＝多半是 goto 失败停在别的页面，或顺企改版挪走了这段文本')
      + '｜前 160 字「' + String(read.head).replace(/\s+/g, ' ').slice(0, 160) + '」'
      + (gotoErr ? '｜goto=' + gotoErr : ''));
  }
  if (m[1] !== String(exp)) {
    throw new Error('账号身份不符：profile 里登录的是店铺 ' + m[1] + '，期望 ' + exp + '（' + ent + '）——拒绝发布，先修 profile/授权');
  }
  log('  账号身份核对通过：店铺 ID ' + m[1] + '（' + ent + '）');
  shopVerifiedAt.set(ent, Date.now());
}

// 进入目标表单页(直连踩点实测的 URL;菜单点击作 fallback——菜单存在隐藏同名 <a> 会误点)
async function gotoForm(page, kind, log, editId) {
  // 1201：不同账号表单 URL 方案不同（示例企业A1=/personal/news_add，示例企业A2=/home/personal/news_add），
  // 从会员中心菜单读真实 href，不硬编码（对齐顶部"表单 URL 不硬编码"注释）；编辑态仍用基址+id。
  const fallback = kind === 'news' ? NEWS_URL : PRODUCT_URL;
  let base = fallback;
  if (!editId) {
    await page.goto(MEMBER_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(e => log('  打开会员中心失败: ' + e.message.slice(0, 60)));
    await sleep(2500);
    const href = await page.evaluate((k) => { const t = k === 'news' ? '发布新闻' : '发布产品'; const form = k === 'news' ? 'news_add' : 'product_add'; const a = Array.from(document.querySelectorAll('a')).find((x) => (x.innerText || '').trim() === t && x.href && x.href.includes(form)); return a ? a.href : null; }, kind).catch(() => null);
    if (href) { base = href; log('  菜单真实入口: ' + href); }
  }
  const url = editId ? base + (kind === 'news' ? '?news_id=' : '?pro_id=') + editId : base;
  // ⚠ 0904 用户实测:草稿箱已有草稿时,表单页加载会弹原生 confirm「是否读取草稿」——
  // 弹窗阻塞期页面脚本初始化时好时坏(读取模板随机失效的根因)。统一先挂 dismiss 监听
  // (=不读取,全新表单),进入表单后由调用方按需换成 accept 监听
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => { log('  [页面弹窗] ' + (d.message() || '').slice(0, 46) + ' → 不读取'); d.dismiss().catch(() => {}); });
  log('打开表单页: ' + url);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(e => log('  打开失败: ' + e.message.slice(0, 80)));
  await sleep(3500);
  if (!checkLogin(page.url())) throw new Error('顺企网未登录(当前 ' + page.url() + '),请先在授权中心重新授权');
  if (!page.url().includes(url.replace(/^https?:\/\/[^/]+/, ''))) {
    log('  ⚠ URL 跳转异常(当前 ' + page.url() + '),尝试菜单点击兜底…');
    const link = page.locator('a:has-text("' + (kind === 'news' ? '发布新闻' : '发布产品') + '")').first();
    await link.click({ force: true }).catch(() => {});
    await sleep(4000);
  }
  log('已进入「' + (kind === 'news' ? '发布新闻' : '发布产品') + '」表单页: ' + page.url());
  // ⚠ 0904 实测:站点检测到「未发布成功内容」会弹 layui 层「是否从草稿箱中加载」,遮罩会挡住
  // 后续一切点击(标题点击 30s 超时的元凶;原生 confirm 监听管不到它)。点「是,加载内容」关层——
  // 加载出的旧内容随后会被本流程全部覆写;不点「否」避免触发清空草稿箱
  try {
    const draftTip = page.locator('.layui-layer:has-text("是否从草稿箱中加载")');
    if (await draftTip.count() > 0) {
      const yesBtn = page.locator('.layui-layer button:has-text("加载内容"), .layui-layer a:has-text("加载内容")').first();
      await yesBtn.click({ force: true }).catch(() => {});
      log('  检测到「草稿箱加载」提示层,已点「是,加载内容」(字段随后覆写)');
      await sleep(3000);
    }
  } catch (_) {}
}

// 编辑器四策略注入(UEditor 官方 API / KindEditor iframe / contenteditable / textarea)
// 0904 实测:裸写 iframe body.innerHTML 绕过 UEditor 内容处理,保存后 h3/li/strong 全被剥成 <p>
// ——必须走 window.UE.getEditor(id).setContent() 官方 API 才保排版
async function fillEditor(page, html, log) {
  // 0) UEditor 官方 API
  // ⚠ 0904 实测:UE.instants 的键是内部名(如 ueditorInstant0)而非 DOM id,拿键去调
  //   UE.getEditor(键) 会创建幽灵实例、内容写进虚空——必须直接用 instants 里的现成实例,
  //   且只认 container 仍挂在文档上的存活实例(图库弹层开关可能导致实例重建)
  const viaUE = await page.evaluate((h) => {
    try {
      if (!window.UE || !window.UE.instants) return false;
      const insts = Object.values(window.UE.instants);
      for (const ed of insts) {
        if (ed && typeof ed.setContent === 'function' && ed.container && ed.container.isConnected && ed.container.getClientRects().length > 0) { ed.setContent(h); return true; }
      }
      return false;
    } catch (e) { return false; }
  }, html).catch(() => false);
  if (viaUE) { log('  正文注入: UEditor API(保排版)'); return true; }
  // 1) KindEditor 类 iframe 编辑器
  const frames = page.frames();
  for (const f of frames) {
    try {
      if (f === page.mainFrame()) continue;
      const ok = await f.evaluate((h) => {
        const b = document.body;
        if (!b || !b.isContentEditable && !/ke-edit|editor/i.test(document.documentElement.className + ' ' + (b.className || ''))) return false;
        b.innerHTML = h;
        b.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }, html).catch(() => false);
      if (ok) { log('  正文注入: iframe 编辑器(' + f.url().slice(0, 60) + ')'); return true; }
    } catch (e) {}
  }
  // 2) contenteditable div(主文档)
  const ce = page.locator('[contenteditable="true"]').first();
  if (await ce.count() > 0) {
    await ce.click({ force: true }).catch(() => {});
    const ok = await page.evaluate((h) => {
      const el = document.querySelector('[contenteditable="true"]');
      el.innerHTML = h;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }, html).catch(() => false);
    if (ok) { log('  正文注入: contenteditable'); return true; }
  }
  // 3) HTML 源码模式 tab(KindEditor 的「HTML」切源码后是 textarea)
  const ta = page.locator('.ke-edit-textarea, textarea[class*=ke], textarea[name*=content], textarea[id*=content]').first();
  if (await ta.count() > 0) {
    await ta.fill(html).catch(() => {});
    log('  正文注入: 源码 textarea');
    return true;
  }
  return false;
}

// 图片上传:页面静态无 file input(踩点实测 files=0,控件点击时动态创建),走「触发点击 + filechooser」
// 图片上传(0902 二次踩点):点击「点击上传」弹 layui「选择图片」层,层内是 iframe
// /home/product/show_list/type/2/... ,内含 input[name=file][multiple](一次可传多张)。
// ⚠ 页面还有 UEditor 的 upfile input,绝不能碰(那是往正文插图)
async function uploadImages(page, images, max, log, opts = {}) {
  const files = images.slice(0, max);
  if (!files.length) return { count: 0, urls: [] };
  // 0907:selectOnly=槽位只选 N 张（新闻=1 张封面），其余上传图供正文占位穿插取 URL
  // 0909 补硬ening:页面上「点击上传」可能命中 UEditor 内部隐藏组件(edui*_upload_dialog)，
  // 必须点可见的那个，否则 Element is not visible 直接炸
  // 0909 晚间改版适配:产品表单图片区改为「上传图片」+「选择图片」双按钮（旧「点击上传」已下线），
  // 按可见性依次尝试 旧按钮 → 新「上传图片」
  // 0924 整页改版：产品图片区是 9 个槽位（#choose-list > .wating-item，首格＝选择主图），
  //   新闻封面是单个「+ 选择或上传封面」按钮（button.na-empty-cover）——两者都是**点槽位本身**
  //   才弹图库层，页面上的「上传图片/选择图片」两颗按钮常驻 w=0（藏在层里），按文案找永远找不到。
  const slotSels = ['#choose-list .wating-item', 'button.na-empty-cover', '.news-image-placeholder'];
  let trigger = null;
  for (const ss of slotSels) {
    const cand = page.locator(ss);
    const n = await cand.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const c = cand.nth(i);
      if (await c.isVisible().catch(() => false)) { trigger = c; break; }
    }
    if (trigger) { log('  上传入口: 槽位 ' + ss); break; }
  }
  const trigTexts = ['点击上传', '上传图片'];
  for (const txt of trigTexts) {
    if (trigger) break;
    const cand = page.locator(':text("' + txt + '")');
    const n = await cand.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const c = cand.nth(i);
      if (await c.isVisible().catch(() => false)) { trigger = c; break; }
    }
    if (trigger) { log('  上传入口: ' + txt); break; }
  }
  // 1203：新闻**编辑**模式下封面已存在，页面上没有可点的上传槽位（`#choose-list` / `na-empty-cover`
  //   都不在），但 `input[name=file][accept*=image]` 是常驻的。此时跳过槽位点击、直接喂 input——
  //   正文占位插图只需要图库 URL，不需要换封面。
  const hasFileInput = async () => (await page.locator('input[name=file][accept*="image"]').count()) > 0;
  if (trigger) {
    await trigger.click({ force: true });
    await sleep(2500);
  } else if (!(await hasFileInput())) {
    log('  ⚠ 未找到「点击上传/上传图片」按钮（且无 file input）');
    return { count: 0, urls: [], rawUrls: [] };
  } else {
    log('  上传入口: 常驻 file input（封面已存在，跳过槽位点击）');
  }
  // 0909 晚间改版:新 UI 点「上传图片」后挂出 WebUploader 隐藏 input(accept=image/jpg,image/jpeg)，
  // 无图库 iframe——直接 setInputFiles 直传。旧 UI 仍走 show_list 图库 iframe（保留兼容）。
  // 响应监听两流通用:kczmupload(旧) / 新端点(带 upload 关键字的 POST,JSON 里 state=SUCCESS&url)
  const wuInput = page.locator('input[name=file][accept*="image"]').first();
  const upUrls = [];
  // 1203：正文插图必须用**平台返回的原样形态**（实测是 `//img.11467.com/…`）。
  // 原样（协议相对）服务端当站内图**原样入库**；补成 `https://` 后服务端当外链去「转存」，
  // 12-03 实测转存链路退化 → 正文 img 一律变成 `lazy.gif` 占位（无 data-src），前台 0 图。
  const upUrlsRaw = [];
  const onUpResp = async (r) => {
    try {
      if (r.request().method() !== 'POST') return;
      const u = r.url();
      if (!/kczmupload|upload/i.test(u)) return;
      const j = await r.json().catch(() => null);
      // 0909 晚间改版:新流返回 {name:"//img.11467.com/...",state:"SUCCESS",msg:...}——URL 在 name 不在 url；
      // msg「存在已上传过图片或视频」=图库内容去重，URL 仍可用；state:error(图片涉嫌违规)=该图弃用
      const jUrl = (j && (j.url || j.name)) || '';
      // 1028 修复：新版 WebUploader 成功响应只有 {name:"//img.11467.com/..."}，**没有 state 字段**。
      // 旧判据要求 j.state==='SUCCESS' ⇒ 4 张图全部只进了 imglist、upUrls 为空 ⇒ 正文 <!--IMG--> 被清空。
      // 现在只要 name/url 像图片地址且 state 不是 error（违规图）就收进 upUrls。
      const looksImg = /\.(png|jpe?g|webp|gif)(\?|$)/i.test(String(jUrl));
      if (jUrl && looksImg && (!j || j.state !== 'error')) {
        const raw = String(jUrl);
        const full = raw.startsWith('http') ? raw : 'https:' + raw;
        if (!upUrls.includes(full)) upUrls.push(full);
        if (!upUrlsRaw.includes(raw)) upUrlsRaw.push(raw);
      } else if (j) {
        log('  上传响应: ' + u.slice(28, 90) + ' ' + JSON.stringify(j).slice(0, 110));
      }
    } catch (_) {}
  };
  page.on('response', onUpResp);
  if (await wuInput.count() > 0) {
    log('  新版上传流(WebUploader): ' + files.length + ' 张');
    const wuN = await page.locator('input[name=file][accept*="image"]').count();
    for (const file of files) {
      const before = upUrls.length;
      const use = workIdx => page.locator('input[name=file][accept*="image"]').nth(workIdx);
      let done = false;
      for (let k = 0; k < wuN && !done; k++) {
        await use(k).setInputFiles([file]).catch(e => log('  setInputFiles err: ' + e.message.slice(0, 50)));
        for (let w = 0; w < 12 && upUrls.length === before; w++) await sleep(1500);
        if (upUrls.length > before) done = true;
      }
      if (done) log('  已传 ' + upUrls.length + '/' + files.length + ': ' + upUrls[upUrls.length - 1].split('/').pop());
      else log('  ⚠ ' + file.split(/[\\/]/).pop() + ' 各 input 均无上传响应');
    }
    page.off('response', onUpResp);
    await sleep(2000);
    return { count: files.length, urls: upUrls, rawUrls: upUrlsRaw };
  }
  // 旧流：等待 show_list 图库 iframe
  let upFrame = null, input = null;
  for (let round = 0; round < 6 && !upFrame; round++) {
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      if (!/show_list|upload/i.test(f.url())) continue;
      const inp = f.locator('input[name=file], input[type=file]').first();
      if (await inp.count() > 0) { upFrame = f; input = inp; break; }
    }
    if (!upFrame) await sleep(1500);
  }
  if (!upFrame) { log('  ⚠ 未找到图库上传 iframe'); await closeLayer(page); return 0; }
  log('  上传 iframe: ' + upFrame.url().slice(0, 80));
  // 0907 定论:kczmupload 响应监听必须在 setInputFiles 之前挂——上传快时监听挂晚一秒就漏掉响应
  // （0909:监听已提前到 trigger 点击后统一挂载，此处不再重复挂）
  // 0907 实测定论(两连坑):①弹层里有多个 file input(本地上传/上传文件夹等),一次性 setInputFiles 到错误
  //    input=全部静默丢弃(响应 0 条,提交后被拒「请选择图片」);②库内按内容去重,重复上传返回原图库 URL
  //  → 逐张、逐 input 试传:响应回来一张再传下一张,upUrls 顺序=files 顺序(封面=upUrls[0])
  const inputs = [];
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    const cnt = await f.locator('input[type=file], input[name=file]').count().catch(() => 0);
    for (let i = 0; i < cnt; i++) inputs.push({ loc: f.locator('input[type=file], input[name=file]').nth(i) });
  }
  log('  候选 file input ' + inputs.length + ' 个');
  let workInput = null;
  const baseName = (p) => String(p).split(/[\\/]/).pop();
  for (const file of files) {
    let done = false;
    for (const cand of (workInput ? [workInput] : inputs)) {
      const before = upUrls.length;
      await cand.loc.setInputFiles([file]).catch(() => {});
      for (let w = 0; w < 10 && upUrls.length === before; w++) await sleep(1500);
      if (upUrls.length > before) { workInput = cand; done = true; break; }
    }
    if (!done) log('  ⚠ ' + baseName(file) + ' 各 input 均无上传响应(可能传失败)');
  }
  log('  上传响应 ' + upUrls.length + '/' + files.length + ' 张: ' + upUrls.map(u => u.split('/').pop()).join(','));
  // 列表视图回「全部文件」(新上传排最前)——缩略图点选前执行
  await upFrame.evaluate(() => { const r = document.querySelector('.gallery-dir-root-link'); if (r) r.click(); }).catch(() => {});
  await sleep(1800);
  // 0904 实测:图库弹层无固定确认按钮——上传完成后需点选缩略图(li.item,新上传排最前),确认按钮才出现
  let picked = 0;
  const pickedUrls = [];
  // 1203：uploadOnly＝只上传拿 URL、不点选不换封面（新闻编辑模式走这条）
  if (!opts.uploadOnly) {
  const wantPick = Math.min(opts.selectOnly || files.length, 9);
  const todayTag = '20' + String(new Date().getFullYear()).slice(2) + '/' + String(new Date().getMonth() + 1).padStart(2, '0') + '-' + String(new Date().getDate()).padStart(2, '0');
  for (let round = 0; round < 8 && !picked; round++) {
    await sleep(1500);
    picked = await upFrame.evaluate((arg) => {
      const base = (u) => String(u).split('/').pop().split('?')[0];
      const wantBase = (arg.urls || []).map(base);
      const items = Array.from(document.querySelectorAll('li.item')).filter(e => {
        const im = e.querySelector('img');
        return im && im.src && /\.(jpg|jpeg|png|webp|gif)/i.test(im.src) && (e.offsetWidth || 0) > 40;
      });
      // 0907:优先按上传响应的真实 URL 匹配缩略图;响应缺失时降级「今日优先」按 DOM 顺序点(旧行为兜底)
      let n = 0;
      if (wantBase.length) {
        for (const wb of wantBase) {
          if (!wb) continue;
          const box = items.find(e => {
            const du = ((e.dataset && e.dataset.url) || '') + '|' + ((e.querySelector('img') || {}).src || '');
            return du.includes(wb);
          });
          if (box) { box.click(); n++; }
          if (n >= arg.want) break;
        }
      } else {
        const today = arg.today;
        const todays = items.filter(e => ((e.dataset && e.dataset.url) || '').includes(today));
        const ordered = todays.length >= arg.want ? todays : todays.concat(items.filter(e => !todays.includes(e)));
        for (const box of ordered) { box.click(); n++; if (n >= arg.want) break; }
      }
      return n;
    }, { want: wantPick, urls: upUrls, today: todayTag }).catch(() => 0);
  }
  log(picked ? '  已点选缩略图 ' + picked + '/' + wantPick + ' 张' : '  ⚠ 未能点选缩略图(li.item 未命中),直接尝试确认…');
  // ⚠ 0905 诊断实锤:新闻/图库选图必须点 iframe 内「确认选择」(layui-btn check-btn)才落表单图片字段,
  //    文字不含「确定」、class 不含 confirm,此前两轮扫描都漏了它
  try {
    const confirmBtn = upFrame.locator('.check-btn, button:has-text("确认选择"), a:has-text("确认选择")').first();
    if (await confirmBtn.count() > 0 && await confirmBtn.isVisible().catch(() => false)) {
      // 确认前捕获选中图 data-url（0905:供正文占位穿插用，li.item 顺序=新上传在前）
      pickedUrls = await upFrame.evaluate((today) => {
        const all = Array.from(document.querySelectorAll('li.item')).filter(e => { const im = e.querySelector('img'); return im && /\.(jpg|jpeg|png|webp|gif)/i.test(im.src) && (e.offsetWidth || 0) > 40; });
        const du = all.map(e => ((e.dataset && e.dataset.url) || (e.querySelector('img') || {}).src || '').trim());
        const todays = du.filter(u => u.includes(today));
        return (todays.length ? todays : du).slice(0, 9);
      }, todayTag).catch(() => []);
      await confirmBtn.click({ force: true }).catch(() => {});
      log('  已点「确认选择」');
      await sleep(2500);
    }
  } catch (_) {}
  page.off('response', onUpResp);
  // 轮询等确认控件(主文档 layui 底部按钮 / iframe 内按钮)
  let confirmed = false, confirmLog = '';
  for (let round = 0; round < 14 && !confirmed; round++) {
    await sleep(1500);
    // 主文档:layui 层按钮 / 可见 确定|完成|保存
    for (const sel of ['.layui-layer-btn a', '.layui-layer button', 'button:has-text("确定")', 'a:has-text("确定")', 'button:has-text("完成")', 'a:has-text("完成")']) {
      try {
        const b = page.locator(sel).last();
        if (await b.count() > 0 && await b.isVisible().catch(() => false)) {
          const txt = (await b.textContent().catch(() => '')) || '';
          if (/确定|完成|保存|选/.test(txt) || sel === '.layui-layer-btn a') {
            await b.click({ force: true }).catch(() => {});
            confirmed = true; confirmLog = '主文档 ' + sel + '(' + txt.trim().slice(0, 10) + ')';
            break;
          }
        }
      } catch (e) {}
    }
    if (confirmed) break;
    // iframe 内按钮(文本或 class 命中确认语义)
    for (const sel of ['button:has-text("确定")', 'a:has-text("确定")', 'input[value="确定"]', 'button:has-text("完成")', 'a:has-text("完成")', '[class*=confirm]', '[class*=btn-primary]', '.bottom-bar button', '.footer button']) {
      try {
        const b2 = upFrame.locator(sel).first();
        if (await b2.count() > 0 && await b2.isVisible().catch(() => false)) {
          const txt = ((await b2.textContent().catch(() => '')) || '').trim();
          if (!txt || /确定|完成|保存|选好|插入|使?用/i.test(txt)) {
            await b2.click({ force: true }).catch(() => {});
            confirmed = true; confirmLog = 'iframe ' + sel + '(' + txt.slice(0, 10) + ')';
            break;
          }
        }
      } catch (e) {}
    }
    if (!confirmed && round === 3) {
      // 校准 dump:列出 iframe 内所有可见按钮文本
      const cands = await upFrame.evaluate(() => Array.from(document.querySelectorAll('button, a, input[type=button]')).filter(e => (e.offsetWidth || 0) > 0 && ((e.innerText || e.value || '') !== '' || /btn|confirm/i.test(e.className.toString()))).map(e => ({ t: (e.innerText || e.value || '').trim().slice(0, 12), c: (e.className || '').toString().slice(0, 46) })).slice(0, 20)).catch(() => []);
      log('  iframe 按钮候选: ' + JSON.stringify(cands));
    }
  }
  log(confirmed ? '  已点确认(' + confirmLog + ')' : '  ⚠ 未找到确认控件,dump 弹层结构供校准…');
  if (!confirmed) {
    const dump = await page.evaluate(() => {
      const l = document.querySelector('.layui-layer');
      return l ? l.outerHTML.replace(/\s+/g, ' ').slice(0, 500) : '(无弹层)';
    }).catch(() => '(dump 失败)');
    log('  弹层: ' + dump);
  }
  await closeLayer(page);
  // 0907 兜底:新闻封面字段直接校验/直写——缩略图点选受图库排序与内容去重影响不可控,input[name=img] 是实际提交值
  if ((opts.selectOnly || 0) === 1 && upUrls.length) {
    const coverSet = await page.evaluate((cu) => {
      const inp = document.querySelector('input[name=img]');
      if (!inp) return { ok: false, err: 'no img input' };
      const cur = (inp.value || '').replace(/^https?:/, '');
      const cb = cu.replace(/^https?:/, '').split('/').pop();
      if (cur && cur.split('/').pop() === cb) return { ok: true, match: true };
      inp.value = cu;
      return { ok: true, changed: true, old: cur.slice(0, 70), now: cu.slice(0, 70) };
    }, upUrls[0]).catch(e => ({ ok: false, err: e.message }));
    log('  封面字段(input[name=img])校验/直写: ' + JSON.stringify(coverSet));
  }
  // 核验槽位:图片槽 img(排除占位图标)
  const slotImgs = await page.evaluate(() => Array.from(document.querySelectorAll('img')).filter(i => i.src && /upload|11467\.com.*(product|bfs|image)/i.test(i.src) && !/transparent|loading|icon|logo/i.test(i.src)).length).catch(() => -1);
  log('  图片槽位识别到 ' + slotImgs + ' 张(人工复核以编辑页为准)');
  }
  return { count: files.length, urls: (upUrls.length ? upUrls : pickedUrls), rawUrls: upUrlsRaw };
}

async function closeLayer(page) {
  const x = page.locator('.layui-layer-close').first();
  if (await x.count() > 0) { await x.click({ force: true }).catch(() => {}); await sleep(800); }
}

async function submit(page, btnText, log) {
  return new Promise(async (resolve) => {
    let dialogMsg = '';
    const handler = (d) => { dialogMsg = d.message(); d.accept().catch(() => {}); };
    page.on('dialog', handler);
    try {
      const btn = page.locator('button:has-text("' + btnText + '"), input[value*="' + btnText + '"], a:has-text("' + btnText + '")').first();
      if (await btn.count() === 0) { log('❌ 未找到「' + btnText + '」按钮'); page.off('dialog', handler); return resolve({ ok: false, err: 'no-submit-btn', dialog: '' }); }
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.click({ force: true });
    } catch (e) { page.off('dialog', handler); return resolve({ ok: false, err: e.message.slice(0, 80), dialog: dialogMsg }); }
    await sleep(6000);
    page.off('dialog', handler);
    const url = page.url();
    log('提交后 URL: ' + url + (dialogMsg ? ' | 弹窗: ' + dialogMsg : ''));
    const bad = /失败|错误|禁止|违规|不能|请/.test(dialogMsg || '') && !/成功/.test(dialogMsg || '');
    resolve({ ok: !bad, err: bad ? dialogMsg : '', url, dialog: dialogMsg });
  });
}

async function dumpForm(page, log, tag) {
  try {
    const info = await page.evaluate(() => {
      const pick = (els) => Array.from(els).slice(0, 40).map(e => ({
        tag: e.tagName.toLowerCase(), type: e.type || '', name: e.name || '', id: e.id || '',
        cls: (e.className || '').toString().slice(0, 50), ph: e.placeholder || '',
        text: (e.innerText || e.value || '').trim().slice(0, 20)
      }));
      return {
        url: location.href,
        inputs: pick(document.querySelectorAll('input:not([type=hidden]), textarea, select')),
        iframes: Array.from(document.querySelectorAll('iframe')).map(f => ({ id: f.id, cls: (f.className || '').slice(0, 40), src: (f.src || '').slice(0, 60) })),
        fileInputs: document.querySelectorAll('input[type=file]').length,
        editables: document.querySelectorAll('[contenteditable=true]').length,
        buttons: pick(document.querySelectorAll('button, input[type=submit], a.btn')).filter(b => /发布|保存|提交/.test(b.text))
      };
    }).catch(() => null);
    if (!info) { log('  dump 失败'); return null; }
    log('== 踩点[' + tag + '] ' + info.url + ' ==');
    log('  file inputs: ' + info.fileInputs + ' | contenteditable: ' + info.editables + ' | iframes: ' + JSON.stringify(info.iframes));
    info.inputs.forEach((e, i) => log('  [' + i + '] <' + e.tag + (e.type ? ':' + e.type : '') + '> name=' + (e.name || '-') + ' id=' + (e.id || '-') + ' cls=' + e.cls + ' ph=' + (e.ph || '-') + ' "' + e.text + '"'));
    log('  提交类按钮: ' + JSON.stringify(info.buttons));
    let shot = null;
    try {
      fs.mkdirSync(SHOT_DIR, { recursive: true });
      shot = path.join(SHOT_DIR, 'shunqi_' + tag + '_' + Date.now() + '.png');
      await page.screenshot({ path: shot }).catch(() => {});
      log('  截图: ' + shot);
    } catch (e) {}
    return info;
  } catch (e) { log('  dump 异常: ' + e.message.slice(0, 80)); return null; }
}

// probe:验证登录 + 分别打开两个表单踩点(产出选择器规格与截图)
async function probe(page, log, opts = {}) {
  log('打开会员中心: ' + MEMBER_URL);
  await page.goto(MEMBER_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(e => log('打开失败: ' + e.message.slice(0, 80)));
  await sleep(3500);
  const logged = checkLogin(page.url());
  log('顺企网登录态: ' + (logged ? '✅ 已登录' : '❌ 未登录(' + page.url() + ')'));
  if (!logged) return { authorized: false, url: page.url() };
  // 0905:quickCheck 的 verifyProbe 只需登录结论;表单踩点 dump 仅 --probe(verbose) 时执行,
  // 否则每次检测都会打开两个表单并产截图,又慢又留垃圾文件
  if (!opts.verbose) return { authorized: true, url: page.url() };
  for (const menu of ['发布产品', '发布新闻']) {
    try {
      // 0904 修复:此处应传 kind('product'/'news')而非中文菜单名——传中文会让 gotoForm
      // 永远命中 product 分支(0904 踩点发现「新闻」实际 dump 的是产品表单)
      await gotoForm(page, menu === '发布产品' ? 'product' : 'news', log);
      await dumpForm(page, log, menu === '发布产品' ? 'product' : 'news');
      await page.goBack().catch(() => {});
      await sleep(2000);
    } catch (e) { log('「' + menu + '」踩点失败: ' + e.message.slice(0, 100)); }
  }
  return { authorized: true, url: page.url() };
}

// ---------------------------------------------------------------- 列表核验（1102 B1）
// 两个通道（草稿补关键词 / 正式发布核验）都要回答同一个问题：「列表里哪一行是刚提交的」。
// 旧实现按标题找第一行：同前缀旧稿会被误改，平台改写标题则永远找不到。判据收在 lib/shunqi-verify.js。

/** 把列表页所有带 ID 的行抠出来（text/ext/id 三元组，交给纯函数挑）。 */
async function scrapeListRows(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('tr,li'))
    .filter(e => e.innerText && /ID:\s*\d+/.test(e.innerText))
    .map(e => {
      const t = e.innerText.replace(/\s+/g, ' ').trim();
      const ext = Array.from(e.querySelectorAll('a')).map(a => a.href)
        .filter(h => /^https?:\/\//.test(h) && !/cp\.11467\.com/.test(h))[0] || '';
      return { text: t.slice(0, 240), id: ((t.match(/ID:\s*(\d+)/) || [])[1] || ''), ext };
    })
    .filter(r => r.id)).catch(() => []);
}

/**
 * 提交前快照列表 ID。必须在填表**之前**做——提交后再看列表，新旧混在一起就分不清了。
 * 返回 Set；失败返回 null（调用方降级按标题认，并在日志里写明「未做 ID 差集」）。
 */
async function snapshotListIds(page, listUrl, log) {
  try {
    await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(1800);
    const rows = await scrapeListRows(page);
    if (!rows.length) { log('  ⚠ 提交前列表快照为空（页面结构变了？），本次按标题核验'); return null; }
    log('  提交前列表快照: ' + rows.length + ' 条 ID');
    return new Set(rows.map(r => String(r.id)));
  } catch (e) {
    log('  ⚠ 提交前列表快照失败（' + String(e.message || e).slice(0, 50) + '），本次按标题核验');
    return null;
  }
}

// 发后回读对外公开页：本次注入的正文图到底活下来了几张（1111 立）。
// 为什么必须回读：1104 修好产品正文插图后，示例企业A机那份适配器仍是旧版（只 news 插图），
// 产品稿占位符被静默删除 ⇒ 线上 0 图＋空挂图注，连着 7 天全绿没人发现——日志说「插了 3 张」不算数。
// 判据正本＝lib/shunqi-public.js（平台会把正文图改写成 lazy.gif + data-src，数 src 或注入签名都是假阴性）。
async function readbackPublic(page, url, expect, log) {
  if (!url || !/\.11467\.com\/(product|news|info)\//.test(url)) return null;
  const out = { verdict: 'unreadable', reason: '', bodyImgs: 0, expect, captions: 0, tpl: '', url };
  let pub = null;
  try {
    pub = await page.context().newPage();
    const host = new URL(url).hostname;
    // 公开页对裸请求返 403/429，必须带本站 Referer（1111 实测）。
    await pub.setExtraHTTPHeaders({ Referer: 'https://' + host + '/' });
    for (let round = 0; round < 2; round++) {
      await pub.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await sleep(round === 0 ? 2500 : 8000);
      const parsed = shunqiPublic.parsePublicPage(await pub.content());
      const j = shunqiPublic.judgeReadback(parsed, expect);
      out.verdict = j.verdict; out.reason = j.reason;
      out.bodyImgs = parsed.bodyImgCount; out.captions = parsed.captions; out.tpl = parsed.tpl;
      if (j.verdict === 'ok' || j.verdict === 'partial') break;
      if (round === 0) log('  发后回读未达预期(' + j.verdict + ')，8 秒后复读一次…');
    }
  } catch (e) {
    out.verdict = 'unreadable';
    out.reason = '回读异常: ' + String(e.message).slice(0, 80);
  } finally {
    if (pub) await pub.close().catch(() => {});
  }
  if (out.verdict === 'ok') log('  ✅ 发后回读公开页: ' + out.reason + '（模板 ' + out.tpl + '）');
  else log('  ⚠ 发后回读公开页[' + out.verdict + ']: ' + out.reason + ' —— 已发布事实不变，需人工核对该篇配图');
  return out;
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  const kind = item.shunqiType === 'news' ? 'news' : 'product';
  const draft = opts.draft !== false;
  const editId = item.newsId ? String(item.newsId) : '';  // 1128 r17：编辑入口复用发布机器（移植旧中心已验证逻辑）
  log('顺企网' + (kind === 'news' ? '发布新闻' : '发布产品') + (draft ? '(草稿模式:填表不提交)' : '') + ': ' + item.title);

  // 页面策略（0909b 修订）：直接使用调用方传入的专用页面（index.js 与 9876 runPublish 均为
  // newPage 后传入、用毕由调用方关闭）。旧逻辑「复用既有 11467 页 + 清场关他人页」在多企业
  // 共用账号/巡检并发时会互相导航踩踏（实测：修复脚本被并行流程带走页面、误提交到新闻表单）。
  // gotoForm 的 URL 校验与 checkLogin 仍在，页面被抢时会被此处兜底发现。
  await assertShop(page, item, log);
  // 1102 B1：提交前先快照列表 ID（必须在填表前——提交后再看，新旧混在一起分不清）。
  // 之后草稿补关键词与正式发布核验都只认「不在快照里的新 ID」。
  const beforeIds = await snapshotListIds(page, kind === 'news' ? NEWS_LIST_URL : PRODUCT_LIST_URL, log);
  await gotoForm(page, kind, log, editId);

  if (kind === 'product') {
    // 1. 读取模板(关键词/参数)——0904 起不再点 #getinfo_keyword 按钮(jQuery 绑定在自动化下
    //    随机不触发),直接调它背后的接口:POST /home/keywords/getinfobyid {id:下拉当前值},
    //    用返回的 data.value[] 填 kkk1-5,与站点处理器同逻辑、数据同源(用户平台侧配置的模板)
    const kwTpl = await page.evaluate(async (tplName) => {
      try {
        const sel = document.querySelector('#keywordsselect');
        // 0909：多企业共用账号时下拉有多个模板，按 item.shunqiTpl 名称切换（默认仍取当前选中值）
        if (sel && tplName) {
          const opt = Array.from(sel.options).find(o => (o.text || '').trim() === tplName) || Array.from(sel.options).find(o => (o.text || '').includes(tplName));
          if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
        }
        const id = sel ? sel.value : '';
        if (!id) return { err: 'no-template-selected' };
        const r = await fetch('/home/keywords/getinfobyid', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' }, body: 'id=' + encodeURIComponent(id), credentials: 'include' });
        const j = await r.json();
        if (j && j.data && Array.isArray(j.data.value)) return { values: j.data.value.map(v => (v || '').trim()).filter(Boolean), title: j.data.title || '' };
        return { err: (j && j.msg) || 'bad-resp' };
      } catch (e) { return { err: e.message.slice(0, 50) }; }
    }, item.shunqiTpl || null).catch(() => null);
    if (kwTpl && kwTpl.values && kwTpl.values.length) {
      // 0909 反自动化升级：合成 input 事件（isTrusted=false）疑似被校验拦截，改 playwright fill 真实输入
      for (let i = 0; i < Math.min(kwTpl.values.length, 5); i++) {
        await page.locator('#kkk' + (i + 1)).fill(kwTpl.values[i]).catch(() => {});
      }
      log('  关键词模板直读: ' + (kwTpl.title || '模板') + ' → ' + Math.min(kwTpl.values.length, 5) + ' 个');
    } else {
      log('  ⚠ 关键词模板直读失败(' + ((kwTpl && kwTpl.err) || '未知') + '),将由 item.keywords 兜底');
    }
    // 参数模板:直调 /home/canshu/getcanshubyid {id:#canshuselect 值} → data.n1/v1..n3/v3(与站点 #getinfo 处理器同逻辑)
    const csTpl = await page.evaluate(async (tplName) => {
      try {
        const sel = document.querySelector('#canshuselect');
        // 0909：同关键词模板，按 item.shunqiTpl 切换参数模板
        // 0924：参数模板与关键词模板是两套列表、名字通常不同 → 另给 shunqiCsTpl 指定，缺省回退 shunqiTpl
        if (sel && tplName) {
          const opt = Array.from(sel.options).find(o => (o.text || '').trim() === tplName) || Array.from(sel.options).find(o => (o.text || '').includes(tplName));
          if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
        }
        const id = sel ? sel.value : '';
        if (!id) return { err: 'no-canshu-selected' };
        const r = await fetch('/home/canshu/getcanshubyid', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' }, body: 'id=' + encodeURIComponent(id), credentials: 'include' });
        const j = await r.json();
        if (j && j.data) return { data: j.data, title: (sel && sel.options[sel.selectedIndex] || {}).text || '' };
        return { err: (j && j.msg) || 'bad-resp' };
      } catch (e) { return { err: e.message.slice(0, 50) }; }
    }, item.shunqiCsTpl || item.shunqiTpl || null).catch(() => null);
    if (csTpl && csTpl.data) {
      // 0924 整页改版：新发表单默认**只渲染 1 行参数**，第 2、3 行的 input 在 DOM 里根本不存在。
      // 0927 定论（用户实测）：「读取模板」按钮 #getinfo 一点，三行全渲染并填值——这才是正路；
      //   旧的「#paAddSpec 点加行 + 手填」在新表单上加不出行，导致本批 20 篇产品只落 n1（二程补）。
      //   保留旧路径仅作 #getinfo 失败时的兜底。
      const needRows = [1, 2, 3].filter((i) => csTpl.data['n' + i] || csTpl.data['v' + i]).length || 1;
      await page.click('#getinfo', { timeout: 8000 }).catch(() => {});
      await sleep(2000);
      const csMiss = [];
      let gotRows = await page.evaluate(() => [1, 2, 3].filter((k) => { const e = document.querySelector('input[name=n' + k + ']'); return e && (e.value || '').trim(); }).length).catch(() => 0);
      if (gotRows < needRows) {
        // 兜底：旧加行 + 直填
        for (let i = 0; i < 5; i++) {
          const have = await page.evaluate(() => [1, 2, 3].filter((k) => !!document.querySelector('input[name=n' + k + ']')).length).catch(() => 3);
          if (have >= needRows) break;
          const add = page.locator('#paAddSpec');
          if (!(await add.count().catch(() => 0))) break;
          await add.click({ force: true }).catch(() => {});
          await sleep(900);
        }
        for (const k of ['n1', 'v1', 'n2', 'v2', 'n3', 'v3']) {
          if (csTpl.data[k] === undefined || csTpl.data[k] === null) continue;
          const loc = page.locator('input[name="' + k + '"]');
          if (await loc.count().catch(() => 0) === 0) { csMiss.push(k); continue; }
          await loc.first().fill(String(csTpl.data[k])).catch(() => csMiss.push(k));
        }
      } else {
        // #getinfo 已填值：逐位核对模板期望值，缺哪个补哪个
        for (const k of ['n1', 'v1', 'n2', 'v2', 'n3', 'v3']) {
          if (csTpl.data[k] === undefined || csTpl.data[k] === null) continue;
          const loc = page.locator('input[name="' + k + '"]');
          if (await loc.count().catch(() => 0) === 0) { csMiss.push(k); continue; }
          const cur = await loc.first().inputValue().catch(() => null);
          if (!(cur || '').trim()) await loc.first().fill(String(csTpl.data[k])).catch(() => csMiss.push(k));
        }
      }
      log('  参数模板' + (csMiss.length ? '直读: ' + (csTpl.title || '模板') + ' → 应填 ' + needRows + ' 行，⚠ 未落到: ' + csMiss.join(',') : '已落位(读取模板): ' + (csTpl.title || '模板') + ' → ' + needRows + ' 行'));
      // 0904 定为示例企业A专属；0924 通用化：企业可用 item.shunqiCity（固定城市）或
      //   item.shunqiCities（轮换城市池）开启同一逻辑，未开启的企业保留模板值不动。
      //   轮换的前提仍是模板里有名字含「区域」的参数位，否则不生效。
      if ((item.enterprise || '') === '示例企业A' || item.shunqiCity || item.shunqiCities) {
        const coopCity = coopCityFor(item.id, item.shunqiCity, item.shunqiCities, item.title);
        const coopOk = await setCoopCity(page, coopCity);
        log(coopOk ? '  合作区域覆写: ' + coopCity : '  ⚠ 未找到合作区域参数位(参数名需含「区域」),保留模板值');
      }
    } else {
      log('  ⚠ 参数模板直读失败(' + ((csTpl && csTpl.err) || '未知') + '),参数留空');
    }
    // 详情参数（1125；1127 自示例企业A机回传件增量移植）：平台把「高级参数模板」在提交时套到正文详情上方，表单只需选中 #canshudetailselect
    //   （name=canshuid）。模板由后台 /canshudetail/ 维护，名字逐字匹配；未选中＝本篇不展示详情参数。
    if (item.shunqiDetailTpl) {
      const dt = await page.evaluate((name) => {
        const sel = document.querySelector('#canshudetailselect');
        if (!sel) return { err: 'no-select' };
        const opt = Array.from(sel.options).find((o) => (o.text || '').trim() === name);
        if (!opt) return { err: 'no-option', opts: Array.from(sel.options).map((o) => (o.text || '').trim()) };
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return { id: opt.value, text: (opt.text || '').trim() };
      }, String(item.shunqiDetailTpl)).catch(() => null);
      if (dt && dt.id) {
        log('  详情参数模板: ' + dt.text + '（提交后展示在正文详情上方）');
      } else {
        log('  ⚠ 详情参数模板未选中(' + ((dt && dt.err) || '未知')
          + (dt && dt.opts ? '；可选: ' + dt.opts.slice(0, 6).join('/') : '') + ')，本篇无详情参数');
      }
    }
    // 产品分类（0909）：分类是搜索式组件（原生 select 只是壳，新分类模板选项不在 options 里）。
    // 先试 select 直选（旧分类可用），失败则走 UI 点击：点分类输入框 → 弹层 → 点完整路径/末段
    if (item.shunqiCat) {
      const target = String(item.shunqiCat).trim();
      let catMsg = await page.evaluate((want) => {
        const sel = document.querySelector('select[name=catid]') || document.querySelector('#catid');
        if (!sel) return '';
        const opt = Array.from(sel.options).find(o => (o.text || '').trim() === want);
        if (opt) {
          sel.value = opt.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          // 0924：分类是 layui form-select（原生 select 之上叠一层 dl/dd）。只改原生值时界面仍显示
          //   「直接选择或搜索」，故同步点一次对应的 dd（存在才点，旧版无此层时跳过）。
          const dd = document.querySelector('.layui-form-select dd[lay-value="' + opt.value + '"]');
          if (dd) dd.click();
          return (opt.text || '').trim();
        }
        return '';
      }, target).catch(() => '');
      if (!catMsg) {
        // 0909b 晚间改版：分类改为「分类模板」下拉，未配置模板时 options 为空（提交报「行业不能为空」）。
        // 兜底：ajaxgetalltype 返回的是含全部类目 option 的 <select> HTML——解析注入表单 select 并选中目标类目。
        const inj = await page.evaluate(async (segs) => {
          try {
            const r = await fetch('/home/product/ajaxgetalltype', { method: 'POST', credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
            const t = (await r.text()).trim();
            const doc = new DOMParser().parseFromString(t, 'text/html');
            const opts = Array.from(doc.querySelectorAll('option'))
              .map(o => ({ v: (o.getAttribute('value') || o.value || '').trim(), t: (o.textContent || '').trim() }))
              .filter(o => o.v && o.t && !/直接选择|请选择|暂无/.test(o.t));
            if (!opts.length) return 'ajax 无可用选项: ' + t.slice(0, 70);
            const sel = document.querySelector('select[name=catid]') || document.querySelector('#catid');
            if (!sel) return 'no catid select';
            for (const o of opts) {
              if (Array.from(sel.options).some(x => x.value === o.v)) continue;
              const ne = document.createElement('option'); ne.value = o.v; ne.text = o.t; sel.appendChild(ne);
            }
            const wantFull = segs.join('/');
            const wantLast = segs[segs.length - 1] || '';
            const all = Array.from(sel.options);
            const pick = all.find(o => (o.textContent || '').trim() === wantFull)
              || all.find(o => wantLast && (o.textContent || '').trim().includes(wantLast))
              || all.find(o => segs.some(s => s && (o.textContent || '').includes(s)))
              || all.find(o => opts.some(x => x.v === o.value));
            if (!pick) return '注入完成但未匹配到目标类目(可选: ' + all.slice(1, 5).map(o => (o.textContent || '').trim()).join(' | ') + ')';
            sel.value = pick.value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            return '注入选中:' + (pick.textContent || '').trim() + '(id=' + pick.value + ')';
          } catch (e) { return 'err ' + e.message.slice(0, 60); }
        }, target.split('/'));
        log('  分类注入: ' + inj);
        if (String(inj).indexOf('注入选中') === 0) catMsg = String(inj).slice(5);
      }
      if (!catMsg) {
        try {
          const box = page.locator('input[placeholder*="直接选择"], input[placeholder*="选择或搜索"]').first();
          await box.click({ force: true });
          await sleep(1200);
          let picked = false;
          try { await page.getByText(target, { exact: true }).first().click({ force: true, timeout: 4000 }); picked = true; } catch (e) {}
          if (!picked) {
            const lastSeg = target.split('/').pop().trim();
            try { await page.getByText(lastSeg, { exact: true }).first().click({ force: true, timeout: 4000 }); picked = true; } catch (e) {}
          }
          await sleep(800);
          await page.keyboard.press('Escape').catch(() => {});
          await sleep(500);
        } catch (e) { catMsg = 'UI点击失败:' + e.message.slice(0, 40); }
        catMsg = catMsg || (await page.evaluate(() => { const s = document.querySelector('select[name=catid]'); return s && s.selectedOptions[0] ? s.selectedOptions[0].text.trim() : ''; }).catch(() => ''));
      }
      log('  产品分类: ' + (catMsg || '未选') + (catMsg && catMsg.includes(target.split('/').pop()) ? ' ✓' : '（⚠ 与目标不符时请人工复核）'));
    }
  }
  // 快照关键词(保存前如被弹层等操作清空,用于重填——0904 实测中途会被清)
  const kwsSnapshot = await page.evaluate(() => [1, 2, 3, 4, 5].map(i => { const e = document.querySelector('#kkk' + i); return e ? (e.value || '').trim() : ''; }).filter(Boolean)).catch(() => []);

  // 2. 标题
  const maxLen = kind === 'news' ? NEWS_MAX_TITLE : PROD_MAX_TITLE;
  const title = String(item.title || '').slice(0, maxLen);
  const titleSel = kind === 'news' ? 'input[name*=title], input[id*=title], input[placeholder*="标题"]' : 'input[placeholder*="禁止特殊符号"], input[name*=title], input[id*=title], input[placeholder*="标题"]';
  const titleL = page.locator(titleSel).first();
  if (await titleL.count() === 0) throw new Error('未找到标题输入框(' + titleSel + '),跑 --probe shunqi 踩点校准');
  // 1126：站点吸顶导航(nav.sq-nav)会盖住已"在视口内"的标题框，普通 click 被它拦截。
  // 先滚到视口中线（scrollIntoView 会同时滚动外层滚动容器），再点；仍不行用下面的直填兜底。
  await page.evaluate(() => {
    const el = document.querySelector('input[name=title], input[id*=title]');
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'nearest' });
  }).catch(() => {});
  await sleep(300);
  try {
    await titleL.click({ force: true, timeout: 8000 });
  } catch (e) {
    log('  ⚠ 标题框点击受阻(' + e.message.slice(0, 40) + '),改 JS 直填');
    await page.evaluate((v) => { const e = document.querySelector('input[name=title]'); if (e) { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); } }, title).catch(() => {});
  }
  if ((await titleL.inputValue().catch(() => '')) !== title) {
    try {
      await humanType(page, titleL, title, cfg, log);
    } catch (e) {
      log('  ⚠ 标题框输入受阻(' + e.message.slice(0, 40) + '),改 JS 直填');
      await titleL.fill(title).catch(() => {});
      if ((await titleL.inputValue().catch(() => '')) !== title) {
        await page.evaluate((v) => { const e = document.querySelector('input[name=title]'); if (e) { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); } }, title).catch(() => {});
      }
    }
  }
  await sleep(800);

  // 1207：填完标题先探一次「标题判重」。平台在标题 change/blur 后就会把内联提示挂上，
  //   早发现能省掉整轮白跑：重复标题实测要白跑 提交尝试(2.5s) + toast 轮询(≤10s) + 回调等待(≤30s)
  //   + 后台 6 轮列表刷新(≈50s) ≈ 90-120s，且结论会误导成「提交没触达」。
  //   与提交后那条判据同源（都走 probeTitleDup/titleDupText），不另写一套词表。
  {
    const pre = await probeTitleDup(page);
    if (pre.hit) {
      log('  ⛔ 填标题后即命中判重: ' + pre.hit);
      const e = new Error('顺企网标题重复（平台判「已发布过此标题」，提示为页面内联文案）：'
        + '请改标题后重投（换图/换封面/改正文均无效）｜原文=' + pre.hit);
      e.titleDuplicate = true; e.preSubmit = true;
      throw e;
    }
  }

  // 2.5 分类(news 级联选择:0905 用户定,按企业知识库行业选最合适分类;非必填,失败保留默认)
  // ⚠ 1013 加诊断：当天 10/10 篇新闻这一步都超时，旧日志只留一句「Timeout 5000ms」，看不出根因
  //   （分类词不在站点字典里？面板没渲染？控件换形状了？）。现在失败时把「控件在不在＋页面上有什么可点」
  //   一起打出来，成功时回读输入框的值——「点到了但没落上」不能按点击次数算成功。
  if (kind === 'news' && item.shunqiNewsCategory) {
    const segs = String(item.shunqiNewsCategory).split('/').map(x => x.trim()).filter(Boolean);
    const catInput = page.locator('input[placeholder*="分类"]').first();
    const dumpCats = () => page.evaluate(() => {
      const box = document.querySelector('input[placeholder*="分类"]');
      const texts = [];
      const nodes = Array.from(document.querySelectorAll('li,dd,a,span,dt')).filter(e => e.offsetParent !== null);
      for (const e of nodes) {
        const t = (e.innerText || '').trim();
        if (t && t.length <= 12 && texts.indexOf(t) === -1) texts.push(t);
        if (texts.length >= 24) break;
      }
      return { has: !!box, ph: box ? (box.getAttribute('placeholder') || '') : '', val: box ? String(box.value || '') : '', texts };
    }).catch(() => null);
    try {
      await catInput.click({ force: true });
      await sleep(1200);
      let picked = 0;
      for (const seg of segs) {
        await page.getByText(seg, { exact: true }).first().click({ force: true, timeout: 5000 });
        picked++;
        await sleep(900);
      }
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(600);
      const back = await catInput.inputValue().catch(() => '');
      const want = segs[segs.length - 1];
      if (picked === segs.length) {
        log(back.indexOf(want) >= 0 ? '  分类已选: ' + segs.join('/') : '  ⚠ 分类点满 ' + picked + ' 级但回读不符(回读="' + back + '",期望含「' + want + '」)——按未选处理,别当成功');
      } else {
        log('  ⚠ 分类只点到 ' + picked + '/' + segs.length + ' 级,保留所选(回读="' + back + '")');
      }
    } catch (e) {
      const d = await dumpCats();
      log('  ⚠ 分类选择失败(' + e.message.slice(0, 40) + '),保留默认分类(非必填) ｜ 传的词=' + segs.join('/')
        + (d ? ' ｜ 控件=' + (d.has ? '在(ph=' + (d.ph || '-') + ',现值="' + d.val + '")' : '无') + ' ｜ 页面上可点文案: ' + d.texts.join(' | ') : ' ｜ 面板读取失败'));
      await page.keyboard.press('Escape').catch(() => {});
    }
  }

  // 3. 图片(product:槽位直传 3-5 张;news:第一张可选)
  //    ⚠ 0904 实测:图库弹层(选择图片)有两个未解问题——①确认控件抓不到,图停在图库进不了槽位;
  //    ②开过弹层后正文排版会被页面逻辑洗掉(h3/li/strong→p)。故 draft 模式默认不传图保排版;
  //    要在草稿里带图,item 加 shunqiDraftImages:true 强制走(接受上述风险)。发布模式照常传图。
  const tryImages = Array.isArray(item.images) && item.images.length && (!draft || item.shunqiDraftImages === true);
  let uploadedUrls = [];
  let inlineUrls = [];
  if (tryImages) {
    // 0907 配图规则:新闻=上传 4 张（1 张选入必填封面槽 + 3 张按占位穿插正文，平均分布）
    const max = kind === 'news' ? 4 : PRODUCT_IMAGES_MAX;
    // 0907 用户定:批量发布时按批次序号轮转图片数组——封面不再恒取 images[0],
    // 避免同批多篇封面重复(0907 实测三篇顺企网新闻封面撞图)。显式 item.coverIndex 优先。
    const ci = (typeof item.coverIndex === 'number')
      ? item.coverIndex
      : (Number.isInteger(item._batchIdx) && item.images.length > 1 ? item._batchIdx % item.images.length : 0);
    const rotImgs = ci > 0 ? item.images.slice(ci).concat(item.images.slice(0, ci)) : item.images;
    if (ci > 0) log(`  封面轮转:批次序号 ${item._batchIdx} → 封面取 images[${ci}] (${path.basename(String(rotImgs[0]))})`);
    const up = await uploadImages(page, rotImgs, max, log, {
      selectOnly: kind === 'news' ? 1 : max,
      // 1203：新闻编辑模式（封面已存在）只上传拿 URL，不点选缩略图——否则会把现有封面换掉
      uploadOnly: kind === 'news' && !!editId,
    }) || { count: 0, urls: [], rawUrls: [] };
    uploadedUrls = (up.urls || []).map(u => u.replace(/^\/\//, 'https://').replace(/^http:\/\//, 'https://'));
    // 正文插图专用：保持平台返回的原样形态（`//img.11467.com/…`）。补 https 会被服务端当外链转存，
    // 12-03 起该转存链路退化 → 正文图全变 lazy 占位（1203 实测：https 形态 0 图 / `//` 形态 3/3 存活）。
    inlineUrls = (up.rawUrls && up.rawUrls.length ? up.rawUrls : uploadedUrls).map(toInlineUrl).filter(Boolean);
    // imglist 直写兜底（0909）：图片自今天起为产品必填（*图片），但图库弹层的「确认选择」控件
    // 一直抓不到（0904 已知问题）→ 图停在图库、imglist 为空 → 提交被拒「i:0n:2」（i=图片数0）。
    // kczmupload 响应已拿到图库 URL，直接按成功产品的格式（//img.11467.com/... 逗号分隔）写入 imglist。
    if (kind === 'product' && uploadedUrls.length) {
      const wr = await page.evaluate((urls) => {
        const el = document.querySelector('input[name=imglist]') || document.querySelector('#imglist');
        if (!el) return 'no-field(imglist 不存在)';
        const cur = (el.value || '').trim();
        if (cur) return '槽位已有值(' + cur.split(',').filter(Boolean).length + ' 张),不覆盖';
        el.value = urls.map(u => String(u).replace(/^https?:\/\//, '//')).join(',');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return '直写 ' + urls.length + ' 张(槽位空→兜底)';
      }, uploadedUrls).catch(e => 'err:' + e.message.slice(0, 40));
      log('  imglist 兜底: ' + wr);
    }
  } else if (draft && Array.isArray(item.images) && item.images.length) {
    log('  草稿模式默认跳过图片上传(保排版;图库选图控件待校准)');
  }

  // 4. 正文(product=内容介绍 / news=新闻内容)
  //    ⚠ 0904 实测:必须喂 item.html(带 h3/li/strong 排版)——喂 content 纯文本会被 UEditor
  //    包成光杆 <p>,存出来毫无排版(此前多轮「排版被洗」排查均为此因)
  const body = String(item.html || item.content || '');
  // 3.5 新闻正文占位穿插（0905 用户定：图片合理穿插正文利于 AI 收录，勿堆开头）
  //     新闻 img 字段=必填封面(置顶展示不可免)，正文插图靠 <!--IMGN--> 占位注入 <img>
  let bodyOut = body;
  let inlineInjected = 0;
  if (uploadedUrls.length > 1) {
    // 1104 修复：正文插图原仅 news 生效（下一条 if 只判 kind==='news'），产品稿占位符被静默删除、
    // 正文无图（用户实测定案：产品正文也可带图）。news=封面外 3 张穿插；product=轮播 4 张的后 3 张
    // 穿插——同 URL 同时出现在顶部轮播与正文，是顺企产品页的正常形态。
    const inlinePool = (inlineUrls.length ? inlineUrls : uploadedUrls).slice(1);
    let qi = 0;
    // 1203 定论（同日两轮实测推翻上午那版）：正文 img 能否存活**只取决于 src 的写法**，与 style/裸 img 无关——
    //   · `src="https://img.11467.com/…"` ⇒ 服务端当成外链去「转存」，12-03 实测转存链路已退化，
    //     落库被改写成 `<img width="800" height="800" class="lazy" src="//static.11467.com/img/lazy.gif">`
    //     （无 data-src）⇒ 前台正文 0 图。11-27 及以前同一写法能成（11-30 起平台改版，progress 里 11-30 后
    //     15/15 全部 missing）。
    //   · `src="//img.11467.com/…"`（协议相对）⇒ 服务端视为站内图**原样入库**，公开页正文 3/3 正常显示
    //     （1203 12:2x 用 61246936 真提交验证：服务端存值就是 `<img src="//img.11467.com/…">`，回读 3/3）。
    // 所以正文插图一律喂 inlinePool（平台返回的原样形态），且保持**裸 `<p><img src="…"/></p>`** 不带 style。
    bodyOut = body.replace(/<!--IMG\d+-->/g, () => (qi < inlinePool.length
      ? '<p><img src="' + inlinePool[qi++] + '"/></p>'
      : ''));
    inlineInjected = qi;
    log('  正文已穿插图片 ' + qi + ' 张(' + kind + ',协议相对形态,占位符替换) 首图=' + (inlinePool[0] || ''));
  } else {
    bodyOut = body.replace(/<!--IMG\d+-->/g, '');
  }
  const ok = await fillEditor(page, bodyOut, log);
  // 1203 诊断：注入后立刻数一遍图（getContent / 编辑器 DOM / 表单字段三处），定位是「注入就丢」还是「提交前被洗」
  try {
    const imgChk = await page.evaluate(() => {
      const inst = (window.UE && window.UE.instants) || {};
      const ed = Object.values(inst)[0] || {};
      const html = typeof ed.getContent === 'function' ? (ed.getContent() || '') : '';
      const root = ed.body || null;
      const ta = document.querySelector('textarea[name=content]');
      const tags = html.match(/<img[^>]*>/g) || [];
      return {
        getContentN: tags.length,
        domN: root ? root.querySelectorAll('img').length : -1,
        taN: (String((ta && ta.value) || '').match(/<img[^>]*>/g) || []).length,
        first: (tags[0] || '').slice(0, 110),
      };
    });
    log('  注入后 img 体检: ' + JSON.stringify(imgChk));
  } catch (_) {}
  // 1203：正文快照——页面在「滚到按钮 / 表单字段变更」这几秒里会把编辑器正文里的图洗掉
  //   （实测：注入后 getContent/DOM/textarea 三处都是 3 张 `//img`，5 秒后提交请求体 img=0）。
  //   先把真值留一份，提交前写回 textarea 并把 UEditor 的 sync 置空，避免提交流程用被洗过的内容覆盖。
  let bodySnapshot = '';
  try {
    bodySnapshot = await page.evaluate(() => {
      const ta = document.querySelector('textarea[name=content]');
      return String((ta && ta.value) || '');
    });
    log('  正文快照: ' + bodySnapshot.length + ' 字符, img ' + ((bodySnapshot.match(/<img[^>]*>/g) || []).length));
  } catch (_) {}
  if (!ok) {
    await dumpForm(page, log, kind + '-editor-miss');
    throw new Error('未定位到正文编辑器(iframe/contenteditable/textarea 均未命中),已 dump 元素,请按截图校准 fillEditor');
  }
  await sleep(1000);

  // 4.5 保存前守卫:
  //  a) 关键词——「读取模板」随机失效(0904 实测时好时坏),为空则用快照→item.keywords 兜底直填
  const marker = (item.content || '').replace(/[#*>`]/g, '').replace(/\s/g, '').slice(0, 12);
  if (kind === 'product') {
    let cur = await page.evaluate(() => [1, 2, 3, 4, 5].map(i => { const e = document.querySelector('#kkk' + i); return e ? (e.value || '').trim() : ''; }).filter(Boolean)).catch(() => []);
    if (!cur.length && Array.isArray(item.keywords) && item.keywords.length) {
      await page.evaluate((vals) => {
        vals.slice(0, 5).forEach((v, idx) => { const e = document.querySelector('#kkk' + (idx + 1)); if (e) { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); } });
      }, item.keywords).catch(() => {});
      log('  关键词为空,已按 item.keywords 直填 ' + Math.min(item.keywords.length, 5) + ' 个');
      cur = item.keywords.slice(0, 5);
    } else if (cur.length < kwsSnapshot.length) {
      await page.evaluate((vals) => {
        vals.forEach((v, idx) => { const e = document.querySelector('#kkk' + (idx + 1)); if (e) { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); } });
      }, kwsSnapshot).catch(() => {});
      log('  关键词曾被清空,已按快照重填 ' + kwsSnapshot.length + ' 个');
    }
    //  b) 正文存活校验——要求 h3 标签仍在(0904 实测: setContent 后 ~30s 内会被页面定时器重洗,
    //     管线必跨该窗口);被洗则立即重写并马上保存
    const needH3 = /<h3/i.test(item.html || body);
    const alive = await page.evaluate((arg) => {
      try {
        const insts = Object.entries(window.UE.instants || {});
        const view = insts.map(([key, ed]) => ({
          key,
          connected: !!(ed && ed.container && ed.container.isConnected),
          len: ed && typeof ed.getContent === 'function' ? ((ed.getContent() || '').replace(/\s/g, '').length || 0) : -1,
          h3: !!(ed && typeof ed.getContent === 'function' && /<h3/.test(ed.getContent() || ''))
        }));
        for (const [, ed] of insts) {
          if (ed && typeof ed.getContent === 'function' && ed.container && ed.container.isConnected) {
            const c = (ed.getContent() || '').replace(/\s/g, '');
            if (c.includes(arg.mk) && (!arg.needH3 || /<h3/.test(c))) return { state: 'ok', view };
            return { state: arg.needH3 && !/<h3/.test(c) ? 'h3-stripped' : 'miss', view };
          }
        }
        return { state: 'no-inst', view };
      } catch (e) { return { state: 'err:' + e.message.slice(0, 40), view: [] }; }
    }, { mk: marker || '段', needH3 }).catch(() => ({ state: 'err', view: [] }));
    log('  编辑器实例透视: ' + JSON.stringify(alive.view) + ' → ' + alive.state);
    if (alive.state !== 'ok') {
      log('  ⚠ 编辑器内容校验未通过(' + alive.state + '),重写正文…');
      await fillEditor(page, bodyOut, log);
    }
  }

  // 5. 提交(draft 不提交)。踩点:提交按钮为 input[type=submit][value=立即发布],页面有多个且部分不可视——
  //    Playwright click 视口检查会报 outside of viewport(0902 实测),改 JS 定位可见按钮 scrollIntoView + JS click。
  //    回执:该站用 layui toast 报错(alert 收不到,0902 实测静默拦截教训)——轮询捕获浮层文案;
  //    成功与否最终以「产品列表实搜标题」为准,不信任单次 toast
  // 保存报文自证(0904):记录实际提交的关键词/排版,便于与落盘结果比对
  page.on('request', (r) => {
    if (/saveproductdraft/.test(r.url()) && r.method() === 'POST') {
      try {
        const body = decodeURIComponent(r.postData() || '');
        const kwFilled = (body.match(/"name":"introarr\[\]","value":"[^"]+/g) || []).length;
        log('  [保存报文] 关键词非空 ' + kwFilled + '/5 | 含h3: ' + /value":"[^"]*<h3/.test(body) + ' | 含strong: ' + /value":"[^"]*<strong/.test(body));
      } catch (e) {}
    }
  });
  if (draft) {
    if (kind === 'product') {
      // 产品通道真存草稿(0904 踩点发现 button#saveProductDraft「保存草稿」):填表后点击,轮询 layui toast 回执。
      // 新闻通道无草稿按钮,维持填表不提交。
      let clicked = false;
      try {
        clicked = await page.evaluate(() => {
          const el = document.querySelector('#saveProductDraft');
          if (!el) return false;
          try { el.scrollIntoView({ block: 'center' }); } catch (e2) {}
          el.click();
          return true;
        }).catch(() => false);
      } catch (e) { clicked = false; }
      if (!clicked) {
        log('⚠ 未找到「保存草稿」按钮');
        throw new Error('顺企产品通道未找到「保存草稿」按钮，未提交（不记为草稿成功）');
      }
      log('  已点「保存草稿」,等待回执…');
      let toastMsg = '';
      for (let i = 0; i < 10; i++) {
        await sleep(1000);
        const msg = await page.evaluate(() => {
          const els = Array.from(document.querySelectorAll('.layui-layer-content, .layui-layer-title'));
          const vis = els.filter(e => e.offsetParent !== null && (e.innerText || '').trim());
          return vis.length ? vis[vis.length - 1].innerText.trim().slice(0, 100) : '';
        }).catch(() => '');
        if (msg && msg !== toastMsg) { toastMsg = msg; log('  提示: ' + msg); break; }
      }
      // 第二程补关键词(0904 抓报文实锤:add 表单的 introarr 在草稿接口不落库,
      // 编辑页 #keywords(name=intro) 直填再存才生效)——按标题实搜拿到 pro_id 后重开编辑页补写
      // 0907 修复:保存草稿后页面仍停在表单页,必须主动跳产品列表页再按标题实搜
      // (此前在表单页上下文找列表行,永远找不到 ID,补写全程被跳过→草稿关键词落库为空)
      let proId = '';
      let pickNote = '';
      for (let i = 0; i < 6 && !proId; i++) {
        await page.goto(PRODUCT_LIST_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        await sleep(4000);
        // 1102 B1：只认新增 ID。旧实现按 title.slice(0,12) 找第一行，同前缀旧稿会被当成
        // 刚存的草稿（关键词补到旧稿上、回填旧 pro_id）。
        const rows = await scrapeListRows(page);
        const picked = shunqiVerify.pickRow({ rows, beforeIds, title, requirePublished: false });
        pickNote = picked.reason;
        if (picked.row) proId = String(picked.row.id);
        else if (picked.reason === 'old-row-only') log('  ⚠ 列表里只有同前缀旧稿、没有新增 ID —— 不认（那会改到旧稿上）');
      }
      if (proId && pickNote === 'new-id-only') log('  ⚠ 新增行标题对不上（平台可能改写过），按新增 ID 认: ' + proId);
      if (!proId) {
        log('  ⚠ 未在产品列表找到新草稿 ID,关键词补充跳过');
        if (!toastMsg) throw new Error('顺企产品草稿无回执且列表找不到新 ID，不能证明已保存');
        // 1030 修：拒收 toast 曾被当成「保存成功」的证据——实测点保存后回执是「请选择图片」，
        // 草稿根本没落库，却返回 draft成功（示例企业A机迁移试发 5 篇全假成功）。列表里查不到 ID 时，
        // 只有非拒收类提示才能算「已保存待确认」。
        // 1112：额度提示多半不含下面这些词，走老路会 return mode:'draft'（上层当「已保存待确认」）。
        if (state.quotaLike(toastMsg)) { const e = new Error('顺企网当日额度用尽（草稿）：' + toastMsg); e.quotaLike = true; throw e; }
        if (/请选择图片|不能为空|请填写|请上传|失败|错误/.test(toastMsg)) {
          throw new Error('顺企产品草稿被拒：' + toastMsg);
        }
        return { url: page.url(), mode: 'draft', api: 'v4', note: toastMsg };
      }
      page.removeAllListeners('dialog');
      page.on('dialog', (d) => { d.dismiss().catch(() => {}); });
      await page.goto(PRODUCT_URL + '?pro_id=' + proId, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(5000);
      const kwJoin = ((typeof kwsSnapshot !== 'undefined' && kwsSnapshot && kwsSnapshot.length) ? kwsSnapshot.join(',') : (Array.isArray(item.keywords) && item.keywords.length ? item.keywords.join(',') : ''));
      if (kwJoin) {
        const setKw = await page.evaluate((v) => {
          const e = document.querySelector('#keywords');
          if (!e) return false;
          e.value = v;
          e.dispatchEvent(new Event('input', { bubbles: true }));
          e.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }, kwJoin).catch(() => false);
        // 参数补填(与关键词同一编辑页会话,直调 canshu 接口)
        const cs2 = await page.evaluate(async () => {
          try {
            const sel = document.querySelector('#canshuselect');
            const id = sel ? sel.value : '';
            if (!id) return null;
            const r = await fetch('/home/canshu/getcanshubyid', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' }, body: 'id=' + encodeURIComponent(id), credentials: 'include' });
            const j = await r.json();
            return j && j.data ? j.data : null;
          } catch (e) { return null; }
        }).catch(() => null);
        if (cs2) {
          // 0927 定论:编辑页同样优先点「读取模板」(#getinfo)出三行并填值;直填只兜空位
          await page.click('#getinfo', { timeout: 8000 }).catch(() => {});
          await sleep(2000);
          await page.evaluate((d) => {
            ['n1', 'v1', 'n2', 'v2', 'n3', 'v3'].forEach(k => { const e = document.querySelector('input[name="' + k + '"]'); if (e && !(e.value || '').trim() && d[k] !== undefined && d[k] !== null) { e.value = d[k]; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); } });
          }, cs2).catch(() => {});
          // 合作区域轮换同上（0924 起支持按企业指定城市池）
          if ((item.enterprise || '') === '示例企业A' || item.shunqiCity || item.shunqiCities) {
            const coopCity2 = coopCityFor(item.id, item.shunqiCity, item.shunqiCities, item.title);
            const coopOk2 = await setCoopCity(page, coopCity2);
            if (coopOk2) log('  合作区域覆写(编辑页): ' + coopCity2);
          }
          log('  参数已补填(编辑页 n1-v3)');
        }
        if (setKw) {
          await sleep(800);
          await page.evaluate(() => { const e = document.querySelector('#saveProductDraft'); if (e) e.click(); });
          await sleep(5000);
          const back = await page.evaluate(() => { const e = document.querySelector('#keywords'); return e ? (e.value || '').trim() : ''; }).catch(() => '');
          log('  关键词已补写(编辑页): ' + (back ? back.slice(0, 40) + '…' : '⚠ 未确认'));
      } else {
          log('  ⚠ 编辑页未找到 #keywords 字段,关键词跳过');
      }
      }
      log('✅ 草稿模式完成(产品):已点保存草稿' + (toastMsg ? ',回执: ' + toastMsg : '') + ' | pro_id=' + proId);
      return { url: PRODUCT_URL + '?pro_id=' + proId, articleId: proId, mode: 'draft', api: 'v4', note: toastMsg };
    }
    // 1029 C5：新闻通道没有保存草稿接口，旧实现只填表不提交却返回 mode:'draft' 成功。
    throw new Error('顺企新闻通道不支持草稿（本次未提交任何内容）；要发请用 --publish');
  }
  // 0909：「自动拥抱广告法」复选框（平台新功能）——用户手动成功时为勾选态，自动化流程从未触碰；
  // 未勾选时提交疑似被静默拦截，提交前确保勾选
  await page.evaluate(() => {
    // 0924 新版在「发布确认」区加了必填条款勾选（产品 #paAgreeTerms / 新闻 #naAgreeTerms，
    //   产品那颗带原生 required）——不勾则 form.checkValidity()=false，点「立即发布」静默无反应。
    for (const id of ['paAgreeTerms', 'naAgreeTerms']) {
      const t = document.getElementById(id);
      if (t && !t.checked) {
        t.checked = true;
        t.dispatchEvent(new Event('input', { bubbles: true }));
        t.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    const c = document.querySelector('input[name=chk-skip-guanggao]');
    if (c && !c.checked) {
      c.checked = true;
      c.dispatchEvent(new Event('click', { bubbles: true }));
      c.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }).catch(() => {});
  // 0909 人机协作模式（opts.humanClick）：自动化填完表后停在提交前，由用户在可见窗口点击
  // 「立即发布」（顺企反自动化校验合成事件，自动点击被静默拦截，人工点击必过）。
  // 等待信号：页面离开 product_add（提交成功跳转）或出现成功 toast；超时 8 分钟按失败返回。
  if (opts.humanClick) {
    log('  ⏸ 表单已填好，请在浏览器窗口点击「立即发布」（8 分钟内）…');
    const t0 = Date.now();
    let done = false;
    while (Date.now() - t0 < 8 * 60 * 1000) {
      await sleep(2500);
      const st = await page.evaluate(() => {
        const layers = Array.from(document.querySelectorAll('.layui-layer-content')).map(e => (e.innerText || '').trim()).filter(Boolean);
        const left = !/product_add|news_add/.test(location.href);
        return { layers, left, hasOk: layers.some(t => /成功|已通过/.test(t)), hasErr: layers.some(t => /失败|错误|被拒|不能|请选择|必须/.test(t)) };
      }).catch(() => null);
      if (st && (st.left || st.hasOk)) { done = true; break; }
      if (st && st.hasErr) { log('  ⚠ 页面提示: ' + st.layers.join(' | ').slice(0, 120) + '（请处理后手动继续，或等超时）'); }
    }
    if (!done) throw new Error('人机协作超时：8 分钟内未检测到发布成功（用户未点击或提交失败）');
    log('  ✓ 检测到发布动作，进入列表核验…');
  }
  // 1128 r12l：新 UI 提交直读绑定 textarea，不触发 UEditor 自动 sync → 服务端收空正文报「不足200字」。
  // 提交前强制 sync 并把存活编辑器内容写回其绑定 textarea。
  const formFieldsRaw = await page.evaluate((h) => {
    try {
      const UE = window.UE;
      if (UE && UE.instants) for (const k in UE.instants) {
        const ed = UE.instants[k];
        if (!ed || typeof ed.getContent !== 'function') continue;
        if (typeof ed.sync === 'function') ed.sync();
        if (ed.textarea) ed.textarea.value = ed.getContent();
      }
      // 1128 r12n：新 UI 真实提交字段是独立 textarea，UEditor sync 覆盖不到 → 直写 html。
      document.querySelectorAll('textarea').forEach((t) => {
        const k = (t.name || '') + '|' + (t.id || '');
        if (/content|detail|body|desc|intro/i.test(k) && !/upload|upfile/i.test(k)) t.value = h;
      });
      return Array.from(document.querySelectorAll('input,textarea,select')).map((e) => ({ t: e.tagName, n: e.name || '', i: e.id || '', y: e.type || '', len: (e.value || '').length }))
        .concat(Array.from(document.querySelectorAll('[contenteditable="true"]')).map((e) => ({ t: 'CE', n: e.className || '', i: e.id || '', y: '', len: (e.innerText || '').length })));
    } catch (e) { return []; }
  }, item.html).catch(() => []);
  const formFields = formFieldsRaw;
  let dialogMsg = '';
  const dlgHandler = (d) => { dialogMsg = d.message(); d.accept().catch(() => {}); };
  page.on('dialog', dlgHandler);
  // 0909 反自动化升级：顺企校验点击事件 isTrusted——JS el.click()（isTrusted=false）会被拒
  // 「后台发布已升级！请更新软件或者移至顺企网官方后台登入发布」。改为两段式：evaluate 只定位
  // 并滚动到可视区，真实点击交给 playwright locator.click（CDP 派发真实输入事件，isTrusted=true）。
  // （0902 曾因 outside of viewport 改 JS click——scrollIntoView 先行解决视口问题，force 跳过剩余检查）
  let submitDiag = null; let formSnapshot = ''; let submitNet = [];
  page.on('response', async (resp) => {
    try {
      const u = resp.url(); const m = resp.request().method();
      if (m === 'POST' && /news|save|add|publish|submit/i.test(u) && !/upload/i.test(u)) {
        const t = await resp.text().catch(() => '');
        submitNet.push({ u: u.slice(0, 100), s: resp.status(), b: t.replace(/\s+/g, ' ').slice(0, 300) });
      }
    } catch (e) { /* 取证不阻断 */ }
  });
  page.on('dialog', async (d) => {
    try { submitNet.push({ alert: d.type() + ':' + d.message().replace(/\s+/g, ' ').slice(0, 200) }); await d.dismiss(); } catch (e) { /* 不阻断 */ }
  });
  if (!opts.humanClick) {
  // 0909 深潜定论（四层诊断）：页面上 10+ 颗同名「立即发布」中 9 颗是屏幕外响应式死拷贝
  // （集中在 x≈-9573），els.find 首个命中必是死拷贝——真实点击落在视口外被浏览器直接丢弃
  // （无痕：无 toast、无跳转、无自动存草稿、submit 不触发）。必须选「视口内的那颗」，
  // 滚动到屏幕中央，再清掉中心点覆盖层（.inputtishi 提示条），拟人轨迹真实点击。
  // 1203 诊断：抓「提交那一瞬真正发出去的正文」——页面提交成功会清表单，事后读 textarea 只会读到空，
  //   所以必须在点之前挂监听，按 URL 解码统计 <img>（判定图是前端丢的还是服务端丢的唯一手段）。
  const postCap = [];
  const capHandler = (r) => {
    try {
      if (r.method() !== 'POST' || !/(product_add|news_add)/.test(r.url())) return;
      const pd = r.postData() || '';
      let dec = pd;
      try { dec = decodeURIComponent(pd.replace(/\+/g, ' ')); } catch (_) {}
      const imgs = dec.match(/<img[^>]*>/gi) || [];
      postCap.push({ len: pd.length, imgs: imgs.length, head: (imgs[0] || '').slice(0, 120) });
    } catch (_) {}
  };
  page.on('request', capHandler);
  const located = await page.evaluate(() => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const vis = Array.from(document.querySelectorAll('input[type=submit][value*="立即发布"], button'))
      .filter(e => /立即发布/.test(e.value || e.innerText || '') && e.offsetWidth > 0 && e.offsetHeight > 0 && e.offsetParent !== null);
    // 0909b:真按钮列筛选放宽为「横向在屏内」即可（改版后表单更高，按钮可能低于视口底 47px+），
    // 纵向交给 scrollIntoView；屏幕外死拷贝(x≈-9573)依旧被 left>=0 排除
    const el = vis.find(e => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= vw + 2 && r.bottom <= vh + 2; })
      || vis.find(e => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= vw + 2; })
      || vis[0];
    if (!el) return null;
    el.setAttribute('data-pub-target', '1');
    try {
      const f = el.closest('form');
      if (f) f.addEventListener('submit', () => { window.__pubSubmitFired = (window.__pubSubmitFired || 0) + 1; }, true);
    } catch (_) {}
    el.scrollIntoView({ block: 'center' });
    return true;
  }).catch(() => null);
  if (!located) { page.off('dialog', dlgHandler); throw new Error('未找到可见的「立即发布」按钮'); }
  await sleep(1200);
  const pt = await page.evaluate(() => {
    const el = document.querySelector('[data-pub-target]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    let x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
    const hidden = [];
    for (let i = 0; i < 8; i++) {
      const top = document.elementFromPoint(x, y);
      if (!top || top === el || el.contains(top)) break;
      try { top.style.display = 'none'; hidden.push(String(top.className || top.id || top.tagName).slice(0, 30)); } catch (_) {}
    }
    return { x, y, hidden };
  }).catch(() => null);
  if (!pt) { page.off('dialog', dlgHandler); throw new Error('「立即发布」按钮定位丢失'); }
  if (pt.hidden && pt.hidden.length) log('  已移除按钮覆盖层: ' + pt.hidden.join(' , '));
  // 1203 定论：**必须走 form.requestSubmit，不能点按钮**。
  //   实测（同一篇、同一注入内容）：真实鼠标点「立即发布」→ 提交请求体里 `<img>` 数＝0（平台在按钮
  //   click 链上把 `src="//img.11467.com/…"` 的图整条删掉，三张全丢）；form.requestSubmit() → 请求体
  //   带 3 张、服务端原样入库、公开页 3/3。所以正文插图虽写成协议相对形态，仍会被按钮链清洗，
  //   只能绕过 click 走原生 submit。
  //   兜底：requestSubmit 若 2.5s 内没抓到提交请求（老浏览器/平台把发布绑在按钮上），回退真实点击，
  //   宁可丢图也不能丢发布（丢图有 publicImgs 回读告警兜着）。
  let submitMode = 'requestSubmit';
  if (bodySnapshot && /<img[^>]*>/i.test(bodySnapshot)) {
    try {
      const restore = await page.evaluate((snap) => {
        const ta = document.querySelector('textarea[name=content]');
        if (!ta) return 'no-field';
        ta.value = snap;
        const inst = (window.UE && window.UE.instants) || {};
        let synced = 0;
        for (const ed of Object.values(inst)) {
          if (ed && typeof ed.sync === 'function') { ed.sync = () => {}; synced++; }
        }
        return 'restored(' + ((String(ta.value).match(/<img[^>]*>/g) || []).length) + ' img, sync-muted ' + synced + ')';
      }, bodySnapshot);
      log('  正文快照回填: ' + restore);
    } catch (e) { log('  ⚠ 正文快照回填失败: ' + String(e.message).slice(0, 60)); }
  }
  // 1207：requestSubmit 前的「过闸三件事」——否则页面 onsubmit=`return check_post()` 会静默 return false，
  //   表现为「点了没反应」：0 个提交请求、0 toast、后台无新增 ID（今天示例企业E那篇真身）。
  //   源码取证（news_add 页 `window.check_post`）：①`if($('#img_pro').val()==''){ layer.msg("请选择图片"); return false }`
  //   ②标题违禁词（价格/多少钱/怎么样）return false ③`check_news_title('#bt','/news/check_name')` 异步判重
  //   ④末尾 `if($('.my_errorC').length>0) flag_pro=false` ⇒ **页面只要还残留校验错误态就整体拦住**。
  //   所以在提交前必须：同步 img_pro ← img（平台选择封面时两者同写，但适配器的「img 字段直写兜底」只写 img）、
  //   把可见按钮的 data-id 交给 setDataId（`#inputnum` 取值来源，未点按钮时为 null）、触发标题 blur 让异步判重返回、
  //   并在确认页面上没有判重文案后清掉残留的 .my_errorC。
  const preSubmit = await (async () => {
    const dupBefore = await probeTitleDup(page);
    if (dupBefore.hit) return { dup: dupBefore.hit, abort: true };
    try {
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll('input[type=submit][value*="立即发布"], button')]
          .filter((e) => /立即发布/.test(e.value || e.innerText || '') && e.offsetParent !== null)[0];
        if (btn && typeof window.setDataId === 'function') { try { window.setDataId(btn); } catch (e) { /* 无 data-id 也无妨 */ } }
        const t = document.querySelector('input[name=title], #bt');
        if (t) {
          t.dispatchEvent(new Event('input', { bubbles: true }));
          t.dispatchEvent(new Event('change', { bubbles: true }));
          try { t.blur(); } catch (e) { /* ignore */ }
        }
      });
    } catch (e) { log('  ⚠ 提交前预置失败: ' + String(e.message).slice(0, 50)); }
    await sleep(1200);   // 等 news/check_name 的异步查重回包
    const dupAfter = await probeTitleDup(page);
    const gate = await page.evaluate((allowClear) => {
      const g = (s) => { const e = document.querySelector(s); return e ? String(e.value || '') : ''; };
      const imgV = g('input[name=img]'), proV = g('#img_pro');
      const proNode = document.querySelector('#img_pro');
      let synced = 'skip';
      // 只有新闻页有 #img_pro（产品页走 imglist）：同步与「封面判空」都只在有该节点的页面生效，
      // 否则产品通道会被这条误判成「封面未落库」整批拦住。
      if (proNode && !proV && imgV) {            // 封面只落到 img、没落到 img_pro ⇒ 平台会判「请选择图片」
        proNode.value = imgV; synced = 'img->img_pro';
      }
      const errNodes = document.querySelectorAll('.my_errorC').length;
      let cleared = 0;
      if (errNodes && allowClear) {
        document.querySelectorAll('.my_errorC').forEach((e) => { e.classList.remove('my_errorC'); cleared++; });
      }
      return { img: imgV.slice(0, 40), imgPro: g('#img_pro').slice(0, 40), hasImgPro: !!proNode, synced, errNodes, cleared, inputnum: g('#inputnum').slice(0, 12) };
    }, !dupAfter.hit).catch(() => ({}));
    log('  提交前过闸: ' + JSON.stringify(gate) + (dupAfter.hit ? ' | 判重命中' : ''));
    return { dup: dupAfter.hit, gate };
  })();
  if (preSubmit.abort || preSubmit.dup) {
    page.off('dialog', dlgHandler);
    page.off('request', capHandler);
    log('  ⛔ 提交前判重命中: ' + (preSubmit.dup || ''));
    const e = new Error('顺企网标题重复（平台判「已发布过此标题」，提示为页面内联文案）：'
      + '请改标题后重投（换图/换封面/改正文均无效）｜原文=' + (preSubmit.dup || ''));
    e.titleDuplicate = true;
    throw e;
  }
  if (preSubmit.gate && preSubmit.gate.hasImgPro && !preSubmit.gate.imgPro) {
    // 封面两个字段都空：再提交也只会被 check_post 的「请选择图片」拦住（白跑一轮）
    page.off('dialog', dlgHandler);
    page.off('request', capHandler);
    const e = new Error('顺企网封面未落库（input[name=img] 与 #img_pro 均为空）——平台 check_post 会直接 return false，'
      + '提交必然 0 请求：请检查选图流程是否点了「确认选择」（日志看「上传入口/已传 N 张/确认选择」）');
    e.coverMissing = true;
    throw e;
  }
  try {
    await page.evaluate(() => {
      const f = document.querySelector('form');
      if (f && typeof f.requestSubmit === 'function') f.requestSubmit();
      else if (f) f.submit();
    });
  } catch (e) { log('  requestSubmit 异常: ' + String(e.message).slice(0, 60)); }
  await sleep(2500);
  if (!postCap.length) {
    log('  ⚠ requestSubmit 未触达提交，回退真实鼠标点击');
    submitMode = 'click';
    // 拟人轨迹移动 → 真实坐标点击（CDP 派发,isTrusted=true）
    await page.mouse.move(Math.max(pt.x - 120, 2), Math.max(pt.y - 90, 2), { steps: 10 }).catch(() => {});
    await sleep(350);
    await page.mouse.move(pt.x, pt.y, { steps: 7 }).catch(() => {});
    await sleep(300);
    await page.mouse.click(pt.x, pt.y);
    await sleep(2500);
  }
  let clicked = true;
  // 提交触达诊断（0909）：2.5s 后看表单 submit 是否真的触发、原生校验是否拦截
  const diag = await page.evaluate(() => {
    const f = document.querySelector('form');
    let invalid = '';
    if (f && !f.checkValidity()) {
      const bad = Array.from(f.elements).find(e => e.willValidate && !e.validity.valid);
      if (bad) invalid = (bad.name || bad.id || '?') + ':' + (bad.validationMessage || '').slice(0, 40);
    }
    return { submitFired: window.__pubSubmitFired || 0, validity: f ? f.checkValidity() : null, invalid, url: location.href.slice(0, 60) };
  }).catch(() => null);
  if (diag) { submitDiag = diag; log('  提交触达诊断(' + submitMode + '): ' + JSON.stringify(diag)); }
  // 1203 诊断：提交请求体里的 <img> 数（页面提交成功会清表单，事后读 textarea 只会得到空，不足以判因）
  try {
    page.off('request', capHandler);
    log('  提交请求体 img: ' + JSON.stringify(postCap));
  } catch (_) {}
  }

  // 1207：标题判重早退——必须放在 toast 轮询与后台 6 轮列表刷新**之前**。
  //   平台把「同标题已存在」做成了页面内联提示（不进 toast/dialog），若不在这里拦，就会一路走到
  //   「列表未命中新增 ID」→ 旧版落进「顺企字段取证」黑箱（1207 示例企业E 4 次误判、耗时 114-121s/次）。
  //   判据只认强特征词（见 TITLE_DUP_RE），页面页脚那段「请勿发布，产品信息，疑问句…」不会误命中。
  //   处置口径写进报错文案：**改标题后重投**；换图/换封面/改正文都无效（平台比的是标题）。
  {
    const dup = await probeTitleDup(page);
    if (dup.hit) {
      page.off('dialog', dlgHandler);
      log('  ⛔ 标题判重命中: ' + dup.hit);
      const e = new Error('顺企网标题重复（平台判「已发布过此标题」，该提示为页面内联文案、不走 toast ⇒ 旧版误判为字段取证）：'
        + '请改标题后重投（换图/换封面无效）｜原文=' + dup.hit);
      e.titleDuplicate = true;
      throw e;
    }
  }

  // 轮询最多 10s 收 layui toast/弹窗文案。1013 起：拿到**结论性**文案就 break——
  //   实测成功篇的 toast 1-2 秒内就到，跑满 10 秒＝每篇白等约 9 秒；
  //   非结论性文案（「提交中」这类）继续轮询，保住 0905 那条「报错文案必须落到 reason」的判据。
  let toastMsg = '';
  const TOAST_FINAL = /\u6210\u529f|\u5df2\u53d1\u5e03|\u5931\u8d25|\u9519\u8bef|\u7981\u6b62|\u8fdd\u89c4|\u4e0d\u80fd|\u8bf7|\u5fc5\u987b|\u5ba1\u6838|\u654f\u611f|\u9650\u6d41/;
  for (let i = 0; i < 10; i++) {
    await sleep(1000);
    const msg = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('.layui-layer-content, .layui-layer-title'));
      const vis = els.filter(e => e.offsetParent !== null && (e.innerText || '').trim());
      return vis.length ? vis[vis.length - 1].innerText.trim().slice(0, 100) : '';
    }).catch(() => '');
    if (msg && msg !== toastMsg) { toastMsg = msg; log('  提示: ' + msg); if (TOAST_FINAL.test(msg)) break; }
  }
  page.off('dialog', dlgHandler);

  // 1128 r13u 负路径早退(回执)：toast/dialog 已含明确拒因/额度提示时立即早退，不依赖提交回调时序。
  const earlyReason = toastMsg || dialogMsg;
  // 1130 同形事故的第二处：这条 toast 早退判据漏改，仍用裸正则 ⇒ 成功回执「产品添加成功请等待审核推送百度」
  // 里的「请」被当拒因，12-01 示例企业E产品稿又整批记 blocked（后台实际已在审核）。判词统一走 cbVerdict：
  // quota ＞ success ＞ reject；success 不早退，交给后面的列表新增 ID 核验（权威判据）。
  const earlyVerdict = cbVerdict(earlyReason);
  if (earlyVerdict === 'quota') { const e = new Error('顺企网当日额度用尽(回执早退): ' + earlyReason); e.quotaLike = true; throw e; }
  if (earlyVerdict === 'reject') {
    throw new Error('顺企网发布被拒(回执早退): ' + earlyReason);
  }
  // 1128 r13v：服务端校验慢时提交回调晚到（实测 >13s），先等回调落地(<=30s)再判因，避免早退判点漏判。
  const tCb = Date.now();
  while (Date.now() - tCb < 30000) {
    if (submitNet.some((x) => /news_add|product_add/.test(x.u || '') && x.b)) break;
    await sleep(500);
  }
  // 1128 r13t 负路径早退：提交回调已含明确拒因/额度提示时立即判因返回，不再跑 6 轮列表轮询（省 ~40-60s/失败篇）。
  const cbBody = submitNet.filter((x) => /news_add|product_add/.test(x.u || '')).map((x) => x.b || '').join('');
  const cbMsg = (cbBody.match(/parent\.iframe\(\s*"([^"]*)"/) || [])[1] || '';
  const cbv = cbVerdict(cbMsg);
  if (cbv === 'quota') { const e = new Error('顺企网当日额度用尽(回调早退): ' + cbMsg); e.quotaLike = true; throw e; }
  if (cbv === 'success') { /* 回执写了「成功」⇒ 不早退，交给下面的新增 ID 核验 */ }
  if (cbv === 'reject') throw new Error('顺企网发布被拒(提交回调早退): ' + cbMsg);

  // 1128 r12h：离开表单页前先抓快照（内联报错/必填项/分类），供「提交未生效」取证。
  formSnapshot = await page.evaluate(() => (document.body ? document.body.innerText.replace(/\s+/g, ' ').slice(0, 500) : '')).catch(() => '');
  // 发布结果实搜核验(product 查产品列表 / news 查新闻列表)
  const listUrl = kind === 'news' ? NEWS_LIST_URL : PRODUCT_LIST_URL;
  await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  // 0905 教训:仅查标题会命中草稿行(立即发布被拦截时表单也会自动存草稿)——必须核对状态字段
  // 0907 修复:列表入库有延迟(实测新闻提交后 15s 查不到、60s 后可见,原单次 4s 等待→假阴性 blocked),
  //           改为最多 6 轮 ×(刷新+等 6s) 轮询
  // 0924：行里除文本外还挂着单篇**对外链接**（产品 <城市>.11467.com/info/<ID>.htm、
  //   新闻 <商铺>.11467.com/news/<ID>.asp）——一并取回，链接汇总表才不用人工进后台逐条抄。
  // 1102 B1：核验只认「提交后新增的 ID」＋ 非草稿状态；标题只作辅助（平台会改写违禁词）。
  // 旧实现用全标题 includes：标题被替换后必然找不到 → 成功稿记 blocked → 改词重投 = 重复上线。
  let found = null;
  let pickReason = '';
  for (let round = 0; round < 6 && !found; round++) {
    await sleep(round === 0 ? 4000 : 6000);
    const rows = await scrapeListRows(page);
    const picked = editId ? { row: rows.find(r => r.id === editId && /审核中|已发布|展示中|通过/.test(r.text)) || null, reason: 'edit-id' } : shunqiVerify.pickRow({ rows, beforeIds, title, requirePublished: true });
    pickReason = picked.reason;
    if (picked.row) { found = picked.row; break; }
    if (round < 5) {
      log('  列表未命中,第 ' + (round + 1) + ' 次刷新重试…（' + pickReason + '）');
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    }
  }
  if (found) {
    log('✅ 顺企网' + (kind === 'news' ? '新闻' : '产品') + '已发布(新增 ID 命中,状态: ' + ((found.text.match(/(审核中|已发布|展示中|通过)/) || ['非草稿'])[0]) + ')');
    if (pickReason === 'new-id-only') log('  ⚠ 标题被平台改写，按新增 ID 认: ' + found.id);
    log('  行: ' + found.text.slice(0, 120));
    if (found.ext) log('  对外链接: ' + found.ext);
    // 0924：url 优先落**单篇对外链接**（旧批次落的是后台列表页，汇总表只能显示"需进后台"）
    const publicUrl = found.ext || '';
    const readback = await readbackPublic(page, publicUrl, inlineInjected, log);
    return { url: publicUrl || listUrl, articleId: found.id, mode: 'publish', api: 'v4', backendUrl: listUrl, publicImgs: readback };
  }
  const reason = toastMsg || dialogMsg || '未捕获到报错文案';
  // 1112：额度提示若不含下面这些词，就会顺着走到「列表未命中新增 ID(可能审核中)」→ blocked 终态（顺企 noRepublishBlocked）＝静默丢稿。
  if (state.quotaLike(reason)) { const e = new Error('顺企网当日额度用尽: ' + reason); e.quotaLike = true; throw e; }
  if (/失败|错误|禁止|违规|不能|请|必须/.test(reason)) throw new Error('顺企网发布被拒: ' + reason);
  if (pickReason === 'old-row-only') {
    throw new Error('顺企网提交后列表只命中同前缀旧稿、没有新增 ID —— 不能证明本次发布成功'
      + '（旧实现会把旧稿当新稿）。回执: ' + reason + '。请人工到后台列表核对');
  }
  throw new Error('顺企字段取证: ' + JSON.stringify(formFields.filter((x) => x.t === 'TEXTAREA' || x.t === 'CE').concat(formFields.filter((x) => x.t !== 'TEXTAREA' && x.t !== 'CE'))).slice(0, 400) + ' | 回调=' + submitNet.filter((x) => /news_add/.test(x.u || '')).map((x) => x.b).join('').slice(0, 60));
}


// 1128 r16：编辑页换封面重提（news_add?news_id=<ID>）。重提＝重新进审核（对外可见，须用户点头）。
async function editNewsCover(page, newsId, cover, log, bodyText, opts) {
  opts = opts || {};
  const url = NEWS_URL + '?news_id=' + newsId;
  page.removeAllListeners('dialog');
  page.on('dialog', async (d) => { log('  [edit弹窗] ' + d.type() + ':' + (d.message() || '').slice(0, 46)); if (d.type() === 'confirm') await d.accept().catch(() => {}); else await d.dismiss().catch(() => {}); });
  log('打开编辑页: ' + url);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(e => log('  打开失败: ' + e.message.slice(0, 80)));
  await sleep(3500);
  if (!checkLogin(page.url())) throw new Error('顺企网未登录(当前 ' + page.url() + '),请先重新授权');
  const diag = await page.evaluate(() => {
    const ta = document.querySelector('textarea[name=content]');
    const btns = Array.from(document.querySelectorAll('input[type=submit],button')).map(b => (b.value || b.textContent || '').trim()).filter(t => /发布|保存|提交/.test(t));
    const coverSlot = !!document.querySelector('button.na-empty-cover, #choose-list .wating-item, .news-image-placeholder');
    const img = document.querySelector('input[name=img]');
    return { taLen: ta ? ta.value.length : -1, btns, coverSlot, imgVal: img ? String(img.value).slice(0, 60) : null, url: location.href.slice(0, 80) };
  }).catch(e => ({ err: String(e.message).slice(0, 80) }));
  log('  edit diag: ' + JSON.stringify(diag));
  if (opts.probeDom) return { probeDom: true, diag };
  if (bodyText && typeof diag.taLen === 'number' && diag.taLen < 200) {
    await page.evaluate((bt) => {
      const ta = document.querySelector('textarea[name=content]');
      if (ta) { ta.value = bt; ta.dispatchEvent(new Event('input', { bubbles: true })); }
      try { if (window.UE && UE.getEditor) { const ed = UE.getEditor('content'); ed.ready(() => { ed.setContent(bt); ed.sync(); }); } } catch (e) {}
    }, bodyText).catch(e => log('  正文同步err: ' + e.message.slice(0, 60)));
    await sleep(1200);
  }
  await uploadImages(page, [cover], 1, log);
  // 1128 r18：移植 0815 已验证编辑提交＝uploadify 队列+form1.requestSubmit（非发布页 #submit）
  const subMsg = await page.evaluate(() => {
    try { if (window.jQuery && jQuery('#uploadify').length) jQuery('#uploadify').uploadifySettings('queueSizeLimit', 1); } catch (e) {}
    const f = document.getElementById('form1');
    if (f && f.requestSubmit) { f.requestSubmit(); return 'form1.requestSubmit'; }
    if (f) { f.submit(); return 'form1.submit'; }
    const sb = document.getElementById('submit'); if (sb) { sb.click(); return 'submit.click'; }
    return 'no-form';
  }).catch(e => 'err ' + e.message.slice(0, 60));
  log('  edit submit: ' + subMsg);
  await sleep(5000);
  await page.goto(NEWS_LIST_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(2500);
  let found = null;
  for (let i = 0; i < 6 && !found; i++) {
    const rows = await scrapeListRows(page);
    found = rows.find(r => r.id === String(newsId) && /审核中|已发布|展示中|通过/.test(r.text)) || null;
    if (!found) await sleep(2500);
  }
  return { ok: !!found, edit: true, url: found ? found.ext : '', listVerified: !!found, diag, submit: subMsg };
}

// 1130 立（真事故后抽成纯函数，便于回归）：提交回调的判读只出三种结论。
//   quota  = 额度/积分用尽（可重投，不判终态）
//   success= 回执明写「成功」→ 不许早退，交给列表新增 ID 核验（权威判据）
//   reject = 回执含明确拒因
// 事故：成功回执「产品添加成功请等待审核推送百度」里的裸「请」被拒稿正则命中 ⇒ 11-30 示例企业E 10 条产品稿
// 全部记 blocked，后台实际全部审核中（产品 ID 61060448…61068190 实测存在）。
function cbVerdict(cbMsg) {
  const m = String(cbMsg || '');
  if (!m) return 'none';
  if (/额度|积分|上限|用完/.test(m)) return 'quota';
  if (/成功/.test(m)) return 'success';
  if (/不足|失败|错误|禁止|违规|不能|请|必须|拒绝|敏感|限流/.test(m)) return 'reject';
  return 'none';
}

// 1207：标题重复判据（纯判据函数，供回归测试直接喂文本）。
// 为什么要有：平台对「同标题已存在」只在**标题框下方给内联提示**——「贵公司已经发布过此标题的产品了，
//   请勿重复发布」——它**不进 layui toast、不走 dialog**。旧实现判因只看 toast/dialog + 后台列表新增 ID，
//   于是四次尝试全落进「顺企字段取证」黑箱，人看到的是「提交没触达/没回执」，实际是标题被判重。
//   代价：每篇白跑 10s toast 轮询 + 6 轮列表刷新 ≈ 60-120s，且结论误导（会去查封面、查网络）。
//   1207 示例企业E实测：改「怎么选」→「的区别」后 9 秒内即发布成功（ID 21840159）。
// 词表取证：页面常驻免责声明里有「请勿发布，产品信息，疑问句…」，所以只认「重复」强特征，
//   不认裸「请勿发布」，避免把自己页脚当拒因（误判会整批静默记失败）。
const TITLE_DUP_RE = /已经发布过此标题|请勿重复发布|名称已存在|请勿重复发送|标题(?:已)?重复|标题已存在|已有相同标题/;

function titleDupText(text) {
  const m = String(text || '').replace(/\s+/g, ' ');
  const hit = m.match(TITLE_DUP_RE);
  if (!hit) return '';
  const i = Math.max(0, m.indexOf(hit[0]) - 20);
  return m.slice(i, i + 90).trim();
}

// 1207：从页面取「标题判重」现场文本。先读标题框所在的表单组（最准），再兜底扫整页前 2400 字。
// 为什么不只读 toast：这条提示是普通 DOM 文本（红字 / em），layui 的 .layui-layer-content 抓不到。
async function probeTitleDup(page) {
  const raw = await page.evaluate(() => {
    const out = [];
    const t = document.querySelector('input[name=title], #formpost [name=title]');
    if (t) {
      let n = t.closest('.form-group, .layui-form-item, table, tr, div');
      for (let i = 0; i < 4 && n; i++) { out.push(n.innerText || ''); n = n.parentElement; }
    }
    out.push(((document.body && document.body.innerText) || '').slice(0, 2400));
    return out.join(' ');
  }).catch(() => '');
  return { raw, hit: titleDupText(raw) };
}

module.exports = { name: 'shunqi', meta: { label: '顺企网', capabilities: ['article', 'image_upload'] }, publish, probe,
  // 1111 加、1113 重接：assertShop 是「防发错店」的硬门，只暴露纯判据函数给测试（不参与发布链路，假 page、不碰浏览器、不改 auth-state）。
  // shopVerifiedAt（1103 缓存表）一并暴露：回归测试在场景间 clear()，防「上一条已通过」短路后面的失败用例。
  editNewsCover,
  __test: { assertShop, expectedShopId, shopVerifiedAt, cbVerdict, toInlineUrl, titleDupText } };
