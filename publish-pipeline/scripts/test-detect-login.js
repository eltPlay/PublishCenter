// test-detect-login.js —— 登录判据（页面层 + 凭证 Cookie 层）的回归测试（0916）
//
// 为什么要有：0916 用户报「明明卡在登录界面，抖音却显示已授权」——抖音/快手未登录不跳转、原地渲染扫码面板，
// 判据退化成「正文里没有登录字样 = 已登录」，而登录页开窗头 ~1 秒正文只有营销外壳（无禁词、readyState 已 complete）,
// 于是在扫码页可见时把卡片翻成「已授权」，可那个 profile 里一条登录凭证 Cookie 都没有。
// 本测试钉住四件事：
//   ① 页面层的三条失败路径（正文空/太短、未渲染完、evaluate 抛错）一律**不作已登录结论**（旧写法全放行）；
//      以及 0916b 的「半渲染/营销外壳」守卫——正文短且一个后台特征词都没有时判未登录（抖音/快手按配置启用），
//      含实测抄录的**未登录侧**（抖音 511 字 / 快手 456 字）与**登录态侧**（快手 10915 字形状）样本
//   ② 凭证层：auth-cookies.json 里该平台的凭证 Cookie 一个都没有 → 即使页面判据过也判未登录 ← 0916 事故用例
//   ③ 不误伤：登录态不落 Cookie 的平台（channels/yidian）自动跳过闸门；读 Cookie 抛错一律不阻断（fail-open）
//   ④ 接线不退化：server.js 的 runAuth/quickCheck 真的走 judgeLoggedIn（防以后被改回页面单层判据）
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-detect-login.js   → 全绿退出码 0
// 已接进 runtime\selfcheck.js 的「1d. 登录态 Cookie 清单一致性」节（每轮体检都会跑）。
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { detectLogin, judgeLoggedIn, credentialCookies, loadCookieCfg } = require(path.join(ROOT, 'auth-manager', 'lib', 'detect-login'));
const platforms = require(path.join(ROOT, 'auth-manager', 'platforms'));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

// 假页面：evaluate 真的去调被测函数传进来的回调（只有 global.document 是假的），
// 这样连「取正文前 1000 字 / 看 readyState / 找禁词」这段逻辑本身也在被测范围内。
function fakePage(opts) {
  const o = opts || {};
  return {
    url() { return o.url; },
    gotoCount: 0,
    lastGoto: null,
    async goto(u) { this.gotoCount += 1; this.lastGoto = u; return null; },
    async waitForTimeout() { return null; },
    locator() { return { first: () => ({ count: async () => (o.selectorCount || 0), isVisible: async () => o.selectorVisible !== false }) }; },
    async evaluate(fn, arg) {
      if (o.evalThrows) throw new Error('Execution context was destroyed, most likely because of a navigation');
      return fn(arg);
    },
    context() {
      return {
        async cookies() {
          if (o.cookieThrows) throw new Error('Target page, context or browser has been closed');
          // cookiesSeq：逐次返回（模拟 warm-up 重导航之后 Cookie 才被平台重签）；
          //   元素可以是 null，用来测「返回的不是数组 → 本层不作证」这条路，所以不做 || [] 兜底
          if (Array.isArray(o.cookiesSeq) && o.cookiesSeq.length) {
            return o.cookiesSeq.shift();
          }
          return o.cookies || [];
        },
      };
    },
  };
}
function withDoc(body, ready, fn) {
  const prev = global.document;
  global.document = { body: { innerText: body }, readyState: ready || 'complete' };
  return Promise.resolve().then(fn).finally(() => { global.document = prev; });
}
const CK_DY = (name) => ({ name: name || 'uid_tt', domain: '.douyin.com' });

const DY = platforms.douyin;
const KS = platforms.kuaishou;
// 0916 事故态（实测形状）：抖音登录页开窗头那一瞬的营销外壳——无任何登录字样、readyState 已是 complete
const SHELL = '网址 抖音 抖音创作者中心·创作者 抖音创作者中心是抖音创作者的一站式服务平台 · 致力于助力创作者高效运营 我是创作者 我是MCN机构 助力创作者高效运营 作品发布及管理 作品数据分析 商单任务变现 '.repeat(3);
// 实测抄录（节选）：抖音未登录停在 /creator-micro/content/manage 时的正文（原页 511 字，取自 临时文件/_cal_dy_out_0916.log）
const DY_LOGGED_OUT = '网址 抖音 抖音创作者中心·创作者 抖音创作者中心是抖音创作者的一站式服务平台 · 致力于助力创作者高效运营 我是创作者 我是MCN机构 扫码登录 如何扫码 打开「抖音APP」点击左上角 扫一扫 验证码登录 密码登录 获取验证码 登录 登录即代表同意用户协议和隐私政策 助力创作者高效运营 作品发布及管理 包括视频、图文、全景视频等体裁 作品数据分析 数据多维度与深度分析，精准化经营 商单任务变现 服务全渠道变现，丰富的变现方式 创作灵感洞察 更多灵感方式及曝光，为创作助力 机构服务权益 千万创作者邀你同行 创作者登录 MCN机构登录 抖音社区自律公约账号授权协议用户服务协议隐私政策账号找回联系我们';
// 实测抄录（节选）：快手未登录停在 /article/manage/video 时的正文（原页 456 字，取自 临时文件/_cal_ks_out_0916.log）
const KS_LOGGED_OUT = '平台介绍 机构入驻 视频上传 快手创作者服务平台 为创作者/机构提供强大的运营管理、数据分析、内容生产等辅助工具、依托平台丰富的资源提供热点趋势，更好的服务每个创作者。 立即登录 平台优势 多维度赋能创作者/机构运营能力，助力账号精细化运营 上传视频 平台热点 机构服务 数据统计 内容推广 上传视频 电脑端上传60帧的高清视频，查看并管理视频状态 让优质作品展示出更好的效果。 去上传 平台热点 实时了解全站热门新鲜事，快速获取平台活动信息 让作品的拍摄拥有更多灵感 机构服务 机构可便捷化运营管理，支持自主签约成员、';
// 实测抄录（节选）：快手**登录态**停在同一 URL 时的正文形状（原页 10915 字，这里取头部 + 复述填充，特征词齐全）
const KS_LOGGED_IN = '3 软件开发导师 发布作品 首页 内容管理 作品管理 合集管理 互动管理 数据中心 成长中心 创作服务 其他服务 视频管理 时间范围 ~ 共365天 全部作品已发布待发布未通过 共195个作品 ' + '老板娘问我，天天发这些内容到底有没有用 '.repeat(30);
const LOGINPAGE = ('抖音创作者中心·创作者 抖音创作者中心是抖音创作者的一站式服务平台 我是创作者 我是MCN机构 扫码登录 如何扫码 打开「抖音APP」点击左上角 扫一扫 验证码登录 密码登录 获取验证码 登录 登录即代表同意用户协议和隐私政策 助力创作者高效运营 '.repeat(2));
const CONSOLE = '创作者中心 首页 作品管理 数据中心 互动管理 创作灵感 我的账号 发布作品 图文 视频 直播 数据概览 播放量 点赞量 评论量 粉丝数 '.repeat(5);

(async () => {
  // ---------- ① 页面层：三条失败路径不再放行 ----------
  const shellPage = fakePage({ url: 'https://creator.douyin.com/', cookies: [] });
  const r1a = await withDoc(SHELL, 'complete', () => detectLogin(shellPage, DY));
  check('★0916 事故态：营销外壳（无禁词、已 complete、正文短）→ 页面层就判未登录（外壳守卫，不再依赖凭证层兜）',
    r1a.ok === false && /^console-shell/.test(r1a.why), `why=${r1a.why} totalLen=${SHELL.length}`);

  const r1a2 = await withDoc('营销外壳但很长'.repeat(400), 'complete', () => detectLogin(fakePage({ url: 'https://creator.douyin.com/' }), DY));
  check('外壳守卫的边界：正文长（>800）但无后台特征词 → 页面层仍判已登录（守卫只咬短正文，记下这个边界）',
    r1a2.ok === true, `why=${r1a2.why} totalLen=${'营销外壳但很长'.repeat(400).length}`);

  const r1a3 = await withDoc('账号概览 内容管理 暂无作品 去发布 '.repeat(15), 'complete', () => detectLogin(fakePage({ url: 'https://creator.douyin.com/' }), DY));
  check('外壳守卫的逃生门：正文短但含后台特征词（刚开通/零作品控制台）→ 判已登录', r1a3.ok === true, `why=${r1a3.why} totalLen=${'账号概览 内容管理 暂无作品 去发布 '.repeat(15).length}`);

  const r1a4 = await withDoc(DY_LOGGED_OUT, 'complete', () => detectLogin(fakePage({ url: 'https://creator.douyin.com/creator-micro/content/manage' }), DY));
  check('实测抄录·抖音未登录页（511 字）→ 判未登录', r1a4.ok === false, `why=${r1a4.why} len=${DY_LOGGED_OUT.length}`);

  const r1a5 = await withDoc(KS_LOGGED_OUT, 'complete', () => detectLogin(fakePage({ url: 'https://cp.kuaishou.com/article/manage/video' }), KS));
  check('实测抄录·快手未登录营销页（456 字）→ 判未登录', r1a5.ok === false, `why=${r1a5.why} len=${KS_LOGGED_OUT.length}`);

  const r1a6 = await withDoc(KS_LOGGED_IN, 'complete', () => detectLogin(fakePage({ url: 'https://cp.kuaishou.com/article/manage/video' }), KS));
  check('实测抄录·快手登录态后台页（特征词齐全）→ 判已登录', r1a6.ok === true, `why=${r1a6.why} len=${KS_LOGGED_IN.length}`);

  const emptyPage = fakePage({ url: 'https://creator.douyin.com/', cookies: [CK_DY()] });
  const r1b = await withDoc('', 'loading', () => detectLogin(emptyPage, DY));
  check('页面层：正文为空且未渲染完 → 判未登录（旧写法判已登录）', r1b.ok === false, `why=${r1b.why}`);

  const shortPage = fakePage({ url: 'https://creator.douyin.com/', cookies: [CK_DY()] });
  const r1c = await withDoc('短正文'.repeat(20), 'complete', () => detectLogin(shortPage, DY));
  check('页面层：正文过短（<200 字）→ 判未登录（旧写法判已登录）', r1c.ok === false, `why=${r1c.why}`);

  const throwPage = fakePage({ url: 'https://creator.douyin.com/', evalThrows: true, cookies: [CK_DY()] });
  const r1d = await detectLogin(throwPage, DY);
  check('页面层：evaluate 抛错（导航销毁执行上下文）→ 判未登录（旧写法 .catch(()=>false) 判已登录）', r1d.ok === false, `why=${r1d.why}`);

  const loginPage = fakePage({ url: 'https://creator.douyin.com/', cookies: [CK_DY()] });
  const r1e = await withDoc(LOGINPAGE, 'complete', () => detectLogin(loginPage, DY));
  check('页面层：登录页禁词命中 → 判未登录', r1e.ok === false, `why=${r1e.why}`);

  const ssoPage = fakePage({ url: 'https://creator.douyin.com/login', cookies: [CK_DY()] });
  const r1f = await detectLogin(ssoPage, DY);
  check('页面层：unauthUrlRegex 命中 → 判未登录', r1f.ok === false, `why=${r1f.why}`);

  const otherPage = fakePage({ url: 'https://www.example.com/', cookies: [CK_DY()] });
  const r1g = await withDoc(CONSOLE, 'complete', () => detectLogin(otherPage, DY));
  check('页面层：域名守卫（不在平台域）→ 判未登录', r1g.ok === false, `why=${r1g.why}`);

  // 1028：公众号被踢回 cgi-bin/home 时 URL 仍是「已登录」页面，正文却写着「登录超时，请重新登录」。
  const wxTimeoutPage = fakePage({ url: 'https://mp.weixin.qq.com/cgi-bin/home?t=home&lang=zh_CN', cookies: [] });
  const r1h = await withDoc('登录超时， 请重新登录 关于腾讯 服务协议 规则中心 腾讯客服', 'complete', () => detectLogin(wxTimeoutPage, platforms.weixin));
  check('★1028 公众号「登录超时」页（URL 仍是 cgi-bin/home）→ 判未登录（不再只看 URL）',
    r1h.ok === false && r1h.why === 'login-timeout-words', `why=${r1h.why}`);

  // 1028：搜狐未登录首页的 .icon-user 是 0×0 隐藏图标——旧写法 count>0 就判「页面已登录」。
  const invisPage = fakePage({ url: 'https://mp.sohu.com/', selectorCount: 1, selectorVisible: false });
  const r1i = await withDoc('搜狐号首页 精选 我的订阅 平台公告 登录 '.repeat(40), 'complete', () => detectLogin(invisPage, platforms.sohu));
  check('★1028 不可见的 successSelector 不算已登录（搜狐 0×0 .icon-user）',
    r1i.ok === false && r1i.why === 'login-words-found', `why=${r1i.why}`);

  const visPage = fakePage({ url: 'https://mp.sohu.com/', selectorCount: 1, selectorVisible: true });
  const r1j = await withDoc('搜狐号首页 精选 我的订阅 平台公告 '.repeat(40), 'complete', () => detectLogin(visPage, platforms.sohu));
  check('可见的 successSelector 照旧放行（收紧只咬不可见命中，不一刀切）',
    r1j.ok === true && r1j.why === 'success-selector', `why=${r1j.why}`);

  // ---------- ② 凭证层：0916 事故用例 ----------
  // 页面判据能过的那一侧，用「真后台页形状」正文（含特征词、够长）；外壳那一侧已在上面的 r1a 里被页面层挡掉。
  const DY_CONSOLE = '作品发布 首页 内容管理 数据中心 收入变现 创作服务 导出数据 作品合集 '.repeat(20);
  const r2a = await withDoc(DY_CONSOLE, 'complete', () => judgeLoggedIn(fakePage({ url: 'https://creator.douyin.com/', cookies: [] }), 'douyin', DY));
  check('★0916 事故用例：页面判据过 + profile 无任何凭证 Cookie → 判未登录'
    + '（1020 分流：罐子整个空＝cookie-jar-empty，与「有别的 Cookie 但没凭证」分开）',
    r2a.ok === false && r2a.why === 'cookie-jar-empty' && r2a.cookie.jarEmpty === true, `why=${r2a.why}`);

  const r2b = await withDoc(DY_CONSOLE, 'complete', () => judgeLoggedIn(fakePage({ url: 'https://creator.douyin.com/', cookies: [CK_DY()] }), 'douyin', DY));
  check('页面判据过 + profile 有 uid_tt → 判已登录', r2b.ok === true, `why=${r2b.why}`);

  const r2c = await withDoc(CONSOLE, 'complete', () => judgeLoggedIn(fakePage({ url: 'https://creator.douyin.com/', cookies: [] }), 'douyin', DY));
  check('真控制台正文 + 无凭证 Cookie → 仍判未登录（凭证层是硬条件）', r2c.ok === false, `why=${r2c.why}`);

  const r2d = await withDoc(CONSOLE, 'complete', () => judgeLoggedIn(fakePage({ url: 'https://creator.douyin.com/', cookies: [{ name: 'sessionid', domain: 'creator.douyin.com', expires: -1 }] }), 'douyin', DY));
  check('会话级凭证 Cookie（expires=-1）也算数 → 判已登录', r2d.ok === true, `why=${r2d.why}`);

  const r2e = await withDoc(CONSOLE, 'complete', () => judgeLoggedIn(fakePage({ url: 'https://creator.douyin.com/', cookies: [{ name: 'sessionid', domain: '.evil.com' }] }), 'douyin', DY));
  check('凭证层的域名过滤：名字对但域不对（.evil.com）→ 判未登录', r2e.ok === false, `why=${r2e.why}`);

  const weiboPage = fakePage({ url: 'https://weibo.com/u/1234567890', cookies: [{ name: 'ALF', domain: '.weibo.com' }] });
  const r2f = await withDoc('微博 首页 我的主页 关注 粉丝 ', 'complete', () => judgeLoggedIn(weiboPage, 'weibo', platforms.weibo));
  check('authUrlRegex 命中 + 有 ALF → 判已登录', r2f.ok === true, `why=${r2f.why}`);

  const r2g = await withDoc('微博 首页 我的主页 关注 粉丝 ', 'complete', () => judgeLoggedIn(fakePage({ url: 'https://weibo.com/u/1234567890', cookies: [] }), 'weibo', platforms.weibo));
  check('authUrlRegex 命中但无 ALF → 判未登录', r2g.ok === false, `why=${r2g.why}`);

  // ---------- ③ 不误伤 ----------
  const r3a = await withDoc(CONSOLE, 'complete', () => judgeLoggedIn(fakePage({ url: 'https://channels.weixin.qq.com/platform', cookies: [] }), 'channels', platforms.channels));
  check('视频号（登录态不落 Cookie，闸门已关）→ 不因缺 Cookie 被判未登录', r3a.ok === true, `why=${r3a.why}`);

  const r3b = await withDoc(CONSOLE, 'complete', () => judgeLoggedIn(fakePage({ url: 'https://mp.yidianzixun.com/#/Home', cookies: [] }), 'yidian', platforms.yidian));
  check('一点号（名单为空，闸门自动跳过）→ 不因缺 Cookie 被判未登录', r3b.ok === true, `why=${r3b.why}`);

  const r3c = await withDoc(CONSOLE, 'complete', () => judgeLoggedIn(fakePage({ url: 'https://creator.douyin.com/', cookieThrows: true }), 'douyin', DY));
  check('凭证层读 Cookie 抛错 → 不阻断（按页面判据算已登录，防把真登录态判死）', r3c.ok === true, `why=${r3c.why}`);

  const ckThrow = await withDoc(CONSOLE, 'complete', () => credentialCookies(fakePage({ url: 'https://creator.douyin.com/', cookieThrows: true }), 'douyin', DY));
  check('credentialCookies 读失败时 checked=false（无法作证，不是「没有凭证」）', ckThrow.checked === false, `reason=${ckThrow.reason}`);

  // ---------- ④-b 1020 warm-up 两读（会话级凭证 Cookie 首读可能为空，不作掉登录结论） ----------
  const WX = platforms.weixin;
  const WX_HOME = 'https://mp.weixin.qq.com/cgi-bin/home?t=home&lang=zh_CN';
  const WX_CRED = [
    { name: 'slave_sid', domain: '.mp.weixin.qq.com', expires: -1 },
    { name: 'bizuin', domain: '.mp.weixin.qq.com', expires: 1792546378 },
  ];
  // 1020 实测形状：首读罐子是空的（06:31 那次），重导航之后 7 项凭证才出现
  const wuA = fakePage({ url: WX_HOME, cookiesSeq: [[], WX_CRED] });
  const wuB = await withDoc(CONSOLE, 'complete', () => judgeLoggedIn(wuA, 'weixin', WX, { warmRetry: true, warmupMs: 0 }));
  check('★1020 事故用例：静默快测首读 0 命中 → warm-up 重导航后读到凭证 → 判已登录且标注 reissuedAfterWarmup',
    wuB.ok === true && wuB.cookie.reissuedAfterWarmup === true && wuA.gotoCount === 1,
    `ok=${wuB.ok} why=${wuB.why} goto=${wuA.gotoCount}`);

  const wuC = fakePage({ url: WX_HOME, cookiesSeq: [[], WX_CRED] });
  const wuD = await withDoc(CONSOLE, 'complete', () => judgeLoggedIn(wuC, 'weixin', WX));
  check('runAuth 路径（不传 warmRetry）→ 一次定论且**绝不重新导航**（保住「窗口里可能正有人输密码」的只读不变量）',
    wuD.ok === false && wuD.cookie.attempts === 1 && wuC.gotoCount === 0,
    `ok=${wuD.ok} attempts=${wuD.cookie && wuD.cookie.attempts} goto=${wuC.gotoCount}`);

  const wuE = await withDoc(CONSOLE, 'complete', () =>
    judgeLoggedIn(fakePage({ url: WX_HOME, cookiesSeq: [[], [{ name: 'ua_id', domain: '.mp.weixin.qq.com' }]] }), 'weixin', WX, { warmRetry: true, warmupMs: 0 }));
  check('分流另一侧：两次都读不到凭证、但罐子里有别的 Cookie → 仍判 no-credential-cookie（真·请重新授权）',
    wuE.ok === false && wuE.why === 'no-credential-cookie' && wuE.cookie.jarEmpty === false && wuE.cookie.secondTotal === 1,
    `why=${wuE.why} jarEmpty=${wuE.cookie.jarEmpty}`);

  const wuF = await withDoc(CONSOLE, 'complete', () =>
    judgeLoggedIn(fakePage({ url: WX_HOME, cookiesSeq: [[], []] }), 'weixin', WX, { warmRetry: true, warmupMs: 0 }));
  check('两次都空且罐子始终为空 → cookie-jar-empty（先重跑检测，别直接喊扫码）',
    wuF.ok === false && wuF.why === 'cookie-jar-empty' && wuF.cookie.attempts === 2,
    `why=${wuF.why} attempts=${wuF.cookie.attempts}`);

  const wuG = await withDoc(CONSOLE, 'complete', () =>
    judgeLoggedIn(fakePage({ url: WX_HOME, cookiesSeq: [[], null], cookieThrows: false }), 'weixin', WX, { warmRetry: true, warmupMs: 0 }));
  check('warm-up 之后读不动（返回非数组）→ 本层不作证 checked=false，不把真登录态判死（fail-open 照旧）',
    wuG.ok === true && wuG.cookie.checked === false, `why=${wuG.why} reason=${wuG.cookie.reason}`);

  const srvSrc = fs.readFileSync(path.join(ROOT, 'auth-manager', 'server.js'), 'utf8');
  check('接线：quickCheck 真的传了 warmRetry，而 runAuth 两处没传（防以后有人把只读路径也接上重导航）',
    /judgeLoggedIn\(page, platform, pf, \{ warmRetry: true \}\)/.test(srvSrc)
    && (srvSrc.match(/judgeLoggedIn\(page, platform, pf\)/g) || []).length === 2, '');
  check('接线：server.js 的失败文案已按 cookie-jar-empty 分流（不再一句「请重新授权」包打两种病）',
    /cookie-jar-empty/.test(srvSrc) && /重跑一次检测/.test(srvSrc), '');

  // ---------- ④-c 1023 搜狐假红：短效派生凭证会重签，probe 要有终审权 ----------
  const SOHU = platforms.sohu;
  const shPage = fakePage({
    url: 'https://mp.sohu.com/mpfe/v4/contentManagement/first/page',
    cookiesSeq: [
      [{ name: 'SUV', domain: '.sohu.com' }, { name: 'gidinf', domain: '.sohu.com' }],
      [{ name: 'SUV', domain: '.sohu.com' }, { name: 'ppinf', domain: '.sohu.com' }],
    ],
  });
  const shR = await withDoc(CONSOLE, 'complete', () => judgeLoggedIn(shPage, 'sohu', SOHU, { warmRetry: true, warmupMs: 0 }));
  check('★1023 搜狐：首读只有非凭证 Cookie → warm-up 走创作者后台页后 ppinf 重签 → 判已登录',
    shR.ok === true && shR.cookie.reissuedAfterWarmup === true && shPage.lastGoto === SOHU.warmupUrl,
    `ok=${shR.ok} goto=${shPage.lastGoto}`);
  check('接线：sohu 配了 warmupUrl/warmupMs（ppinf 只在后台页加载时重签）',
    !!SOHU.warmupUrl && /contentManagement/.test(SOHU.warmupUrl) && SOHU.warmupMs >= 6000, '');
  check('接线：quickCheck 在凭证层没过且平台有 verifyProbe 时用 API probe 终审（1023 用户定：所有平台都要能救）',
    /!r\.ok && r\.cookie && pf\.verifyProbe/.test(srvSrc) && /probeRescued/.test(srvSrc), '');

  // ---------- ④ 接线不退化 + 清单一致性 ----------
  const srv = fs.readFileSync(path.join(ROOT, 'auth-manager', 'server.js'), 'utf8');
  check('server.js 的 runAuth 走 judgeLoggedIn', /judgeLoggedIn\(page, platform, pf\)/.test(srv), '');
  check('server.js 不再自带 detectLogin 定义（判据只有一处正本）', !/async function detectLogin/.test(srv), '');
  const jlCount = (srv.match(/judgeLoggedIn\(/g) || []).length;
  check('server.js 里 judgeLoggedIn 有 3 处调用（runAuth 主循环 / 收尾复检 / quickCheck）', jlCount >= 3, `实际 ${jlCount} 处`);

  const cfg = loadCookieCfg();
  const badCfg = Object.entries(platforms).filter(([k]) => {
    const s = cfg[k];
    return !s || (s.cookieGate !== false && (!(s.cookies || []).length || !(s.domains || []).length));
  }).map(([k]) => k);
  check('每个平台的凭证名单都可用（或已显式 cookieGate:false）', badCfg.length === 0, badCfg.join(','));

  const badWhy = Object.entries(cfg).filter(([, v]) => v && v.cookieGate === false && !v.cookieGateWhy).map(([k]) => k);
  check('关闭闸门的平台必须写明理由（cookieGateWhy）', badWhy.length === 0, badWhy.join(','));

  const noWords = Object.entries(platforms).filter(([, v]) => !(v.forbiddenWords || []).length).map(([k]) => k);
  check('每个平台都配了禁词表（否则页面层第 4 步会一律判未登录）', noWords.length === 0, noWords.join(','));

  // ---------- ⑤ lib/login.js 的 checkLogin 同样有凭证硬门（1009 顺企网假阳性） ----------
  const login = require(path.join(ROOT, 'lib', 'login'));
  const SH = platforms.shunqi;
  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wb-login-state-'));
  const shCfg = Object.assign({}, SH, { name: 'shunqi', profileDir: tmpDir });
  const chCfg = Object.assign({}, platforms.channels, { name: 'channels', profileDir: tmpDir });
  const noop = function () {};
  const r5a = await withDoc('', 'complete', () => login.checkLogin(fakePage({ url: SH.homeUrl, cookies: [], selectorCount: 0 }), shCfg, noop));
  check('⑤a 顺企空正文＋无 uid/user_token → checkLogin 判未登录（1009 04:40 假阳性复现）', r5a === false, 'got=' + r5a);
  check('⑤b 判未登录时不落 .login.json（防把假阳性写成 7 天登录态）', !fs.existsSync(path.join(tmpDir, '.login.json')), '');
  const r5c = await withDoc('', 'complete', () => login.checkLogin(fakePage({ url: SH.homeUrl, cookies: [{ name: 'uid', domain: '.11467.com' }], selectorCount: 0 }), shCfg, noop));
  check('⑤c 同页带 uid 凭证 Cookie → 放行并落状态文件（硬门只咬缺凭证，不一刀切拦死）', r5c === true && fs.existsSync(path.join(tmpDir, '.login.json')), 'got=' + r5c);
  const r5d = await withDoc('', 'complete', () => login.checkLogin(fakePage({ url: 'https://channels.weixin.qq.com/platform', cookieThrows: true, selectorCount: 0 }), chCfg, noop));
  check('⑤d 显式 cookieGate:false 的平台不阻断（channels＝登录态不落 Cookie）', r5d === true, 'got=' + r5d);
  fs.rmSync(tmpDir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length ? '❌' : '✅'} ${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
})();
