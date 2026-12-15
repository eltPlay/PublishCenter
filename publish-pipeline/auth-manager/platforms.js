// platforms.js —— 发布中心平台授权配置（登录页/检测规则/端口基址/预估有效期）
// ⚠ portBase 只是**基址**：真实端口 = portBase + 企业偏移，见 auth-manager/ports.js（唯一来源）。
//   别在这里或 config.json 里再写死某个企业的端口（selfcheck「1f. 端口分配」会拦）。
// 2026-08-28：移除 juejin/bilibili/oschina/dayu/yidian（卡片与适配器一并下线，适配器移 platforms/_disabled/），
//             新增 xiaohongshu（仅授权，发布适配器待接入）。
// 2026-09-11：yidian（一点号）重新上线——平台实测存活（注册开放/接口在线），
//             适配器 platforms/yidian.v4.js 走站点官方接口（存草稿 + 真发布），非旧填表版。
// 检测逻辑：URL 命中 unauthUrlRegex → 未登录；命中 authUrlRegex → 已登录；
//           否则看 successSelector 元素命中 或 页面无 forbiddenWords 任一词
// expectedDays：**上限天数**，参与「预计到期」的计算（规则见 auth-manager/session-expiry.js 文件头）：
//              预计到期 = min(Cookie 声明到期, 会话建立/续期时间 + 本值)。
//              取值口径=「有依据才写」：2026-09-14 由本机 Cookies 库 (expires_utc − creation_utc) 反推的
//              平台声明天数，或本机持续观察到的实际维持天数；没有任何依据的平台写 null（宁缺勿造，
//              此时若也读不到 Cookie，卡片就不显示日期）。各平台依据来源与调研结论见 auth-cookies.json
//              的 evidence 字段（那里记录「这个天数凭什么」）。
//              ⚠ 剩余超过 90 天（session-expiry.js 的 HORIZON_DAYS）时，卡片不给具体日期、改说「登录态长效」——
//              因为平台声明的长寿命只是 Cookie 的 Max-Age，风控（异地/多设备/高频/新设备）会提前强制下线。
//              ⚠ 旧口径「上次检测时间 + 本值」已于 0914 废弃：那个日期每点一次「检测」就往后滑，与会话寿命无关。
module.exports = {
  toutiao: {
    label: '今日头条',
    portBase: 9231,
    expectedDays: 60,      // sessionid/sid_tt/uid_tt 实测 60 天
    loginUrl: 'https://mp.toutiao.com/profile_v4/index',
    homeUrl: 'https://mp.toutiao.com/',
    unauthUrlRegex: /login|signin|passport|register/i,
    authUrlRegex: /mp\.toutiao\.com\/(profile_v4|manage|ugc)/i,
    successSelector: '[class*=user-info] [class*=name], [class*=nickname], img[class*=avatar]',
    forbiddenWords: ['登录', '注册', '扫码登录']
  },

  baijiahao: {
    label: '百家号',
    portBase: 9232,
    expectedDays: 400,     // BDUSS/STOKEN 实测 400 天（百度系长寿命登录态）
    loginUrl: 'https://baijiahao.baidu.com/builder/theme/bjh/login',
    homeUrl: 'https://baijiahao.baidu.com/',
    unauthUrlRegex: /builder\/theme\/bjh\/login|passport|\/login|register/i,
    authUrlRegex: /writercn|builder\/home|dashboard/i,
    successSelector: '[class*=nickname], [class*=user-info] [class*=name], img[class*=avatar]',
    forbiddenWords: ['登录/注册百家号', '立即加入', '立即注册']
  },
  zhihu: {
    label: '知乎',
    portBase: 9233,
    expectedDays: 180,     // z_c0 实测 180 天（d_c0/q_c1 400 天只是设备标识）
    loginUrl: 'https://www.zhihu.com/signin',
    homeUrl: 'https://www.zhihu.com/',
    unauthUrlRegex: /signin|\/login|passport|register/i,
    authUrlRegex: /zhihu\.com\/(people|u)\/|follow\/column/i,
    successSelector: 'img[class*=Avatar], [class*=AppHeader-userInfo], button[aria-label*="我的"]',
    forbiddenWords: ['登录知乎', '注册知乎', '手机号登录', '扫码登录']
  },
  csdn: {
    label: 'CSDN',
    portBase: 9234,
    expectedDays: 180,     // UserToken 一族实测 180 天
    loginUrl: 'https://passport.csdn.net/login',
    homeUrl: 'https://www.csdn.net/',
    unauthUrlRegex: /passport\.csdn\.net\/login|\/login|register/i,
    authUrlRegex: /csdn\.net\/(u|user)/i,
    // 1028：首页文章列表里满是 `[class*=user-info]`（作者署名链接），旧选择器把游客首页判成已登录。
    // 只认顶部工具栏里登录后才出现的头像容器（本机实测：未登录 0 命中，登录后 .hasAvatar/[class*=Avatar] 可见）。
    successSelector: '#csdn-toolbar .hasAvatar, #csdn-toolbar [class*="Avatar"], #csdn-toolbar .user-info',
    forbiddenWords: ['登录', '注册']
  },
  sohu: {
    label: '搜狐号',
    portBase: 9236,
    expectedDays: 14,      // ppinf/pprdig 实测 14 天（每次访问搜狐会续期，故比日期更耐用）
    loginUrl: 'https://mp.sohu.com/mpfe/v4/login',                  // 2026-08-19 用户反馈：旧 mp/login 404
    homeUrl: 'https://mp.sohu.com/',
    // 1023：ppinf/pprdig 在创作者后台加载时才重签（10-23 实测：卡片红了一晚，重授权窗口一开、未扫码，ppinf 当场重签）；
    //   快测首读 0 命中后的 warm-up 必须走后台页，且要等够重签时间，否则会继续误报 no-credential-cookie。
    warmupUrl: 'https://mp.sohu.com/mpfe/v4/contentManagement/first/page',
    warmupMs: 12000,
    unauthUrlRegex: /mpfe\/v4\/login|\/login|passport|register/i,
    authUrlRegex: /mp\.sohu\.com\/(main|home|article|v4\/manage)/i,
    successSelector: '[class*=user], [class*=avatar], [class*=nick]',
    forbiddenWords: ['登录', '立即注册', '扫码登录']
  },
  weixin: {
    label: '微信公众号',
    portBase: 9237,
    expectedDays: 6,       // 会话 Cookie 一族（slave_sid/bizuin/…）实测 5.96 天；wxuin 400 天不绑定
    loginUrl: 'https://mp.weixin.qq.com/',
    homeUrl: 'https://mp.weixin.qq.com/cgi-bin/home?t=home&lang=zh_CN',
    unauthUrlRegex: /^https?:\/\/mp\.weixin\.qq\.com\/?(\?[^/]*)?$/i,  // 根路径（扫码页）
    authUrlRegex: /cgi-bin\/home|cgi-bin\/frame/i,
    successSelector: '.weui-desktop_name, [class*=account_info] , [class*=weui-desktop_account]',
    // 扫码登录页文案必须进禁词表，否则「无禁词即已登录」兜底会误判（0831 实测会话过期仍显示已授权）
    forbiddenWords: ['立即注册', '使用账号密码登录', '扫码登录', '扫描二维码', '账号登录', '手机登录'],
    // API 级二段验证：URL/元素检测通过后，再用适配器 probe 带.Cookie 实调接口确认会话有效性
    // （weixin 会话在服务端过期时页面 URL 看不出来，必须实调才能发现）
    verifyProbe: (r) => !!(r && r.hasToken)
  },
  netease: {
    label: '网易号',
    portBase: 9245,
    expectedDays: 365,     // 凭证是 P_INFO（实测 .163.com 域、persistent=1、到期 2027-09-16＝约 365 天）
    loginUrl: 'https://mp.163.com/login.html',
    homeUrl: 'https://mp.163.com/',
    unauthUrlRegex: /login|passport|signin|register/i,
    authUrlRegex: /mp\.163\.com\/(main|wemedia|dashboard)/i,
    successSelector: '[class*=avatar], [class*=user], [class*=nickname]',
    forbiddenWords: ['登录', '注册', '立即登录'],
    // 0916 用户定：**不再保留授权窗口**。取证：①0915 实测把 Chrome 彻底关掉（Browser.close、端口确认已死）
    // 再用同 profile 重拉，后台仍是登录态；②0916 实测凭证是 `.163.com` 域的 P_INFO，persistent=1、到期 2027-09-16
    // （约 365 天；NTES_SESS / NTES_YWPT_UID 在这个账号里根本不存在，NTESwebSI 是匿名指纹，都不能当凭证）。
    // 所以：授权成功即走普通路径（窗口按窗口策略收掉）、空闲回收照常回收——发布与存草稿都不需要窗口在。
    // ⚠ 早先那行 `keepAuthWindow: true` 是 0831「会话 Cookie、关窗即失效」结论的遗留，该结论已证伪。
  },
  xiaohongshu: {
    label: '小红书',
    portBase: 9248,
    expectedDays: 365,     // web_session 实测 365 天
    loginUrl: 'https://creator.xiaohongshu.com/',
    homeUrl: 'https://creator.xiaohongshu.com/',
    unauthUrlRegex: /login|signin|passport|register/i,
    authUrlRegex: /creator\.xiaohongshu\.com\/(dashboard|publish|home)/i,
    successSelector: '[class*=avatar], [class*=user], img[class*=avatar]',
    forbiddenWords: ['登录', '注册', '扫码登录']
  },
  shunqi: {
    label: '顺企网',
    portBase: 9249,
    expectedDays: 7,       // 0915 实测订正：登录态靠 uid + user_token **持久 Cookie（各 7 天）**；PHPSESSID 只是 1 天滚动会话，
                           // 过期由 user_token 自动重建，故不作为到期判据（auth-cookies.json 只列 uid/user_token）。
                           // ⚠ 若某次授权后没有 user_token，实际寿命会退回 ~1 天甚至 1 小时（0904 观测），届时卡片会显示「到期时间未知/估算」。
    // B2B 信源平台(GEO 12 步流程第 08 步)。登录页有滑块核验,授权时人工拖一次自动跳转
    // 0902 用户指正:会员登录在 cp.11467.com 控制台子域(非 www 站点 login.htm)
    // ⚠ homeUrl 为合理推测(/home/index),首次授权成功后按实际跳转校准
    // ⚠ 0904 观测:授权后 1 小时即掉线、profile 只剩匿名 PHPSESSID——那是「没有 user_token」的状态；
    //   0915 实测:有 user_token 时**实例重启也保持登录**（会员中心直接以示例企业A账号打开）。
    //   故登录态以 uid/user_token 为准；无 token 时才需「授权后尽快发布」。
    loginUrl: 'https://cp.11467.com/home/login/index',
    homeUrl: 'https://cp.11467.com/home/personal/index', // 0905 修正:/home/index 未登录也能打开,URL 判定恒真→假已授权;会员中心未登录必跳登录页
    unauthUrlRegex: /home\/login|\/login\/|register/i,
    authUrlRegex: /cp\.11467\.com\/home\/(?!login)/i,
    successSelector: '[class*=user], [class*=member], [class*=nick], [class*=avatar]',
    forbiddenWords: ['登录', '注册', '免费注册', '请登录']
  },
  bilibili: {
    label: 'B站专栏',
    portBase: 9241,
    expectedDays: 180,     // SESSDATA/bili_jct 实测 180 天
    // 0904 重新上线（适配器 platforms/bilibili.v4.js，API 模式发布专栏图文）
    // 直接开专栏创作后台：未登录会被 302 到 passport.bilibili.com 扫码，登录后跳回
    loginUrl: 'https://member.bilibili.com/platform/upload-text',
    homeUrl: 'https://member.bilibili.com/platform/upload-text',
    unauthUrlRegex: /passport\.bilibili\.com|\/login/i,
    authUrlRegex: /member\.bilibili\.com\/platform/i,
    successSelector: '[class*=avatar], [class*=nickname], [class*=user-name]',
    forbiddenWords: ['扫码登录', '密码登录', '短信登录', '立即注册']
  },

  weibo: {
    label: '微博',
    portBase: 9250,
    expectedDays: 30,      // ALF 实测 30 天（SUB/SUBP 365 天更久，但带会话过期戳的是 ALF）
    // 0909 接入：图文(带图微博)适配器 platforms/weibo.v4.js（页面内 API 直调）。
    // ⚠ PC 新设备登录必触发短信验证且不入受信设备（官方客服口径）→ Cookie 失效只能人工重授权；
    //   Cookie 里 ALF 内含过期时间戳，probe 可顺带返回供巡检提前告警
    // ⚠ 0910 实测（用户首次授权即假阳性）：未登录时 weibo.com 整站不跳转，落在
    //   weibo.com/newlogin（login.php 会 302 过去）原地渲染「登录面板 + 完整落地页(热门feed)」——
    //   落地页带头像/user/head 类名元素，旧 successSelector 必假阳性（登录取态：主窗口登录面板点
    //   「登录/注册」另弹 passport.weibo.com 弹窗，扫码/短信在弹窗完成，主窗口登录后才跳转）。
    //   修法同 0909 快手/抖音：unauthUrlRegex 补 newlogin、successSelector 置永假、禁词用登录面板实词
    loginUrl: 'https://weibo.com/login.php',
    homeUrl: 'https://weibo.com/',
    unauthUrlRegex: /passport\.weibo\.com|\/login\.php|newlogin|signin/i,
    authUrlRegex: /weibo\.com\/(u|n)\/|feedtop/i,
    successSelector: '#__never_match__',
    forbiddenWords: ['二维码登录', '验证码登录', '账号登录', '登录/注册', '未注册手机', '注册微博']
  },
  kuaishou: {
    label: '快手图文',
    portBase: 9251,
    expectedDays: 7,       // kuaishou.server.webday7_* 实测 7 天（0914 经 CDP 读到）
    // 0909 接入：图文适配器 platforms/kuaishou.v4.js（UI 自动化，cp.kuaishou.com tabType=2）。
    // creator.kuaishou.com 307 → cp.kuaishou.com（0909 实测）；webday7 系列 Cookie 预计 7 天量级，待实测校准
    loginUrl: 'https://cp.kuaishou.com/',
    homeUrl: 'https://cp.kuaishou.com/article/manage/video',
    // 0909 晚修假阳性（实测定论）：未登录时该 URL **不跳转**，原地展示「立即登录」营销页——
    // 旧 authUrlRegex 命中该 URL、旧 successSelector 命中营销图 → 从未授权也判已授权。
    // 现改为不设正向判据（successSelector 永不命中），靠 forbiddenWords + 适配器 probe 实检页面正文。
    unauthUrlRegex: /passport\.kuaishou\.com|\/login/i,
    successSelector: '#__never_match__',
    forbiddenWords: ['立即登录', '扫码登录', '登录快手', '密码登录', '立即注册'],
    // 0916b 标定（两侧都是本机实测，样本页 = scripts/backend-urls.js 的后台结果核查页）：
    //   登录态（示例企业A，cp.kuaishou.com/article/manage/video）：正文 10915 字，特征词命中 6/6，未登录词 0；
    //   未登录（example_client_a，同一 URL）：正文 456 字营销页，特征词 0/6，命中「立即登录」，接口清单里
    //   只剩 passport 登录链路（登录态才发的 /rest/cp/creator/pc/home/userInfo 等一个都没有）。
    //   ⚠ 接口级探针走不通（已实测证伪，别再去试）：页面内直连 fetch 那套 /rest/... 接口，登录态与未登录
    //   返回**同一份** {"result":10001,"message":"网络不畅"} —— 缺站点的签名头。
    //   这组词同时是「外壳守卫」的逃生门：正文短但含特征词（刚开通、零作品的控制台）仍判已登录。
    consoleMarkers: ['作品管理', '全部作品', '成长中心', '发布作品', '数据中心', '创作服务'],
    shellBodyChars: 800
  },
  douyin: {
    label: '抖音图文',
    portBase: 9252,
    expectedDays: null,    // 未实测：0914 该 profile 无登录态 Cookie（当时未授权）→ 不显示估算，登录后复测
    // 0909 接入：图文适配器 platforms/douyin.v4.js（UI 自动化，upload?default-tab=3）。
    // 未登录跳 sso.douyin.com；Cookie 时效待实测（社区经验活跃可用数周，掉线多由风控触发）
    loginUrl: 'https://creator.douyin.com/',
    homeUrl: 'https://creator.douyin.com/creator-micro/home',
    // 0909 晚修假阳性（实测定论）：未登录时该 URL 不跳转，原地展示扫码/验证码/密码登录面板——
    // 旧 authUrlRegex 命中该 URL → 从未授权也判已授权。同快手：靠 forbiddenWords + probe 实检。
    unauthUrlRegex: /sso\.douyin\.com|\/login/i,
    successSelector: '#__never_match__',
    forbiddenWords: ['扫码登录', '验证码登录', '密码登录', '短信登录', '登录即代表'],
    // 0916b 标定（用户提议用后台结果核查页做样本，两侧取证）：
    //   未登录侧 = 0916 本机实测（示例企业B，creator.douyin.com/creator-micro/content/manage）：
    //     落地 URL **就是请求的那个 URL**（不跳转）、正文 511 字营销外壳 + 登录面板，
    //     下表 6 个特征词 0 命中，未登录词全中（扫码登录/验证码登录/密码登录/登录即代表/我是创作者/我是MCN机构）；
    //   登录态侧 = 0914 本机实测记录（示例企业A，**同一个 URL**，见 临时文件/probe_manage_douyin.log）：
    //     可见 tab「作品 作品合集 / 全部 / 已发布 / 审核中 / 未通过 / 体裁 / 所有时间 / 导出数据」，
    //     正文含「作品发布 首页 内容管理 数据中心 收入变现 创作服务 … 导出数据 没有更多作品」。
    //   ⚠ 正因两侧会渲染在**同一个 URL** 上，网址本身不能当判据（用户提议的"网址标定"就此证伪）；
    //     能当判据的是正文特征词——它是「外壳守卫」的逃生门。
    //   ⚠ 不要收录「作品发布」：登录页的营销文案「作品发布及管理」里也有它（实测命中，会破坏两侧区分度）。
    //   ⚠ 登录态侧目前**没有可复现的活样本**（示例企业A/example_client_a抖音号均已取消授权、示例企业B未登录），故本平台暂不加
    //     接口级探针；等有一个真登录的抖音号，再用它标定接口判据（依据层级：官方＞实测＞未找到）。
    consoleMarkers: ['内容管理', '数据中心', '创作服务', '导出数据', '作品合集', 'AI工坊'],
    shellBodyChars: 800
  },

  channels: {
    label: '视频号图文',
    portBase: 9254,
    expectedDays: null,    // 未实测：0914 该 profile 已清空（个人号测试授权收回）→ 登录后复测
    // 0912 接入：图文适配器 platforms/channels.v4.js（UI 自动化，助手图文创作页直达路由
    // /platform/post/finderNewLifeCreate）。登录=微信扫码（同公众号 UX），Cookie 时效待实测校准。
    // 未登录访问 /platform 会被踢到登录页/原地渲染扫码 iframe（SAU 观察 login.html + qrconnect 双信号）。
    // 与公众号同族风控：扫码授权 + 真实实例 + 篇间休息节奏照旧。
    loginUrl: 'https://channels.weixin.qq.com/',
    homeUrl: 'https://channels.weixin.qq.com/platform',
    unauthUrlRegex: /\/login|qrconnect/i,
    authUrlRegex: /channels\.weixin\.qq\.com\/platform/i,
    successSelector: 'img[class*=avatar], [class*=user], [class*=nick]',
    forbiddenWords: ['扫码登录', '扫描二维码', '使用微信扫一扫', '二维码已过期']
  },

  yidian: {
    label: '一点号',
    portBase: 9253,
    expectedDays: 3,       // 本机实测：0911 接入 → 0912 首篇正式发布成功 → 0914 检测已掉线（≤3 天）
    // 该站风控对账号极敏感（检测一次=重载 SPA + 1 个接口请求，按新号额度足以顶到验证码墙）。
    // 0911 曾设 skipAutoCheck:true 摘出自动巡检/检查全部；0912 自动巡检删除后用户定「一点号不用摘出」，
    // 标记已删——「检查全部」与单平台检测照常覆盖本平台。
    // 0911 重新上线：适配器 platforms/yidian.v4.js（页面内调官方接口：POST /model/Article 存草稿
    // + GET /api/post/publish?post_id= 真发布 + POST /upload?action=base64image 传图）。
    // 判据在真实授权实例上双向标定（0911 实测，非推测）：
    //   已登录 → URL 落到控制台 hash 路由 mp.yidianzixun.com/#/Home
    //   未登录 → URL 停在站点根 /（落地页）或 /register（注册向导，均无 hash）
    //   ⚠ 控制台的真实路径是 **/register/#/Home**（站点 SPA base 就是 /register/）——
    //     unauthUrlRegex 若写 /\/register/ 会把已登录控制台判成未登录（踩过，已修：必须带 $ 锚定）
    //   ⚠ window.mpuser / #__val_ 只在落地页存在且恒为 undefined，不可作判据（实测证伪）。
    // 禁词只用落地页/登录弹窗专有整串（控制台实测 0 命中）；勿加裸「登录」二字。
    loginUrl: 'https://mp.yidianzixun.com/',
    homeUrl: 'https://mp.yidianzixun.com/',
    unauthUrlRegex: /\/login|signin|\/register\/?$/i,
    authUrlRegex: /\/#\/[A-Za-z]/i,
    successSelector: '#__never_match__',
    forbiddenWords: ['注册一点号', '视频提供：沸点视频', '账号密码登录', '验证码登录', '其他登录方式']
  }
};

// ===== API 级二段验证配置（2026-08-31 全平台防误判）=====
// quickCheck 在 URL/元素检测通过后，用适配器 probe 带 Cookie 实调一次真实接口确认会话有效性。
// 教训：公众号是双层会话——页面 cookie 存活（URL/元素检测全过）但发文接口 session 已过期，
// 纯 URL 检测永远发现不了。各平台按 probe 返回结构定义判定条件。
const VERIFY_PROBES = {
  // 头条：probe 返回包装结构 {authorized, session:{code,...}}，判定要取 session.code；
  // code=0 会话正常；2222/3001/3002/7050 是 secsdk 风控挑战码——能收到挑战说明会话已认证
  // （cookie 失效的请求会被重定向到登录页，到不了风控层），不能误判为登录失效（0831 实测教训）
  toutiao:   (r) => {
               const s = r && r.session;
               const c = s && typeof s.code === 'number' ? s.code : undefined;
               return !!(r && (r.authorized === true || c === 0 || [2222, 3001, 3002, 7050].includes(c)));
             },
  baijiahao: (r) => !!(r && r.errmsg === 'success' && r.data && r.data.user),
  zhihu:     (r) => !!(r && r.id),
  csdn:      (r) => !!(r && r.code === 200),
  sohu:      (r) => !!(r && r.code === 2000000 && r.data && r.data.data && r.data.data[0] && r.data.data[0].accounts && r.data.data[0].accounts.length),
  netease:   (r) => !!(r && (r.hasToken || r.uiLoggedIn)),
  xiaohongshu: (r) => !!(r && r.loggedIn),
  // 顺企网:适配器 probe 以会员中心重定向判断登录(0905 假阳性修复的 API 级兜底)
  shunqi:   (r) => !!(r && r.authorized === true),
  // B站：probe 返回 /x/web-interface/nav 的 JSON，code=0 且 data.isLogin 才算有效
  bilibili:  (r) => !!(r && r.code === 0 && r.data && r.data.isLogin),
  // 微博：probe 页面级判据——未登录访问 weibo.com 必被重定向到 newlogin（0910 实测定论：
  // /ajax/user/info 已 404 下线、sideInterested/sidedetail/statuses/config 游客态也 ok:1，API 均不可用）
  weibo:     (r) => !!(r && r.loggedIn),
  // 快手：probe 打开发布管理页，未登录会被 302 到 passport.kuaishou.com
  kuaishou:  (r) => !!(r && r.loggedIn),
  // 抖音：probe 打开 creator 首页，未登录会被踢到 sso.douyin.com
  douyin:    (r) => !!(r && r.loggedIn),
  // 一点号：probe 单请求判据 —— 控制台 /api/refact-get-main-data2（已登录 200+result；未登录 204 空）；
  // ⚠ 该站有频率风控（连发十余请求即 298 要求填图片验证码），故 probe 只发一个请求，且 298 不当未登录
  yidian:    (r) => !!(r && r.loggedIn),
  // 视频号：probe 打开助手后台，未登录会被踢到登录页/出现扫码 iframe（同公众号家族）
  channels:  (r) => !!(r && r.loggedIn)
};
for (const [k, fn] of Object.entries(VERIFY_PROBES)) {
  if (module.exports[k]) module.exports[k].verifyProbe = fn;
}
