// backend-urls.js —— 「结果核查页」地址表（发布后看内容/草稿/审核状态的页面）
//
// 为什么单独成模块：这张表有两个消费者——CLI 工具 open-platform.js 与批量实测脚本
// verify-backend-urls.js。放在 CLI 脚本里会导致 require 它时**顺带执行 CLI 主流程**
// （0915 实测：verify 脚本一跑就打印 open-platform 的用法错误）。数据与 CLI 分开就没事。
//
// verified=true = 已实测可正常打开（判据：标题 + 正文里有内容列表，不是 HTTP 200）；
// 未实测的如遇 404/跳首页，用 open-platform.js --url 指定正确地址后把 verified 改 true，
// 并用 verify-backend-urls.js 回归。
// 不在表里的平台 → 回退平台配置的 homeUrl（多数是门户首页，仅作兜底）。
const BACKEND_URL = {
  // —— 0915 逐个实测确认（示例企业A登录态下打开，读页面内容确认是「内容管理/作品管理」列表）——
  toutiao: { url: 'https://mp.toutiao.com/profile_v4/graphic/articles', note: '作品管理（已发布/审核中/草稿箱）', verified: true },
  baijiahao: { url: 'https://baijiahao.baidu.com/builder/rc/content?type=news', note: '内容管理·图文', verified: true },
  csdn: { url: 'https://mp.csdn.net/mp_blog/manage/article', note: '内容管理（全部/已发布/草稿箱）', verified: true },
  sohu: { url: 'https://mp.sohu.com/mpfe/v4/contentManagement/first/page', note: '我的内容（全部/已发布/未通过）', verified: true },
  kuaishou: { url: 'https://cp.kuaishou.com/article/manage/video', note: '作品管理（已发布列表）', verified: true },
  yidian: { url: 'https://mp.yidianzixun.com/#/ArticleManual/original/all', note: '内容管理·全部（含待审核，可删稿）', verified: true },
  // weixin / weibo 落地后由 POST_OPEN 再跳一步（token/uid 得现取），见 open-platform.js。
  weixin: { url: 'https://mp.weixin.qq.com/cgi-bin/home?t=home&lang=zh_CN', note: '首页 → 自动跳草稿箱（token 现取）', verified: true },
  weibo: { url: 'https://weibo.com/', note: '首页 → 自动跳本账号主页（uid 现取）', verified: true },
  bilibili: { url: 'https://member.bilibili.com/platform/home', note: '创作中心首页（稿件/图文列表在「内容管理」悬浮菜单里；⚠ 深链 /upload-manager/opus 在本实例里 hydration 不出来——0915 实测前台可见状态下 15 秒仍只渲染导航，不是懒加载）', verified: true },
  // —— 0915 用户授权后逐个实测（示例企业A登录态；每条都用**新标签页**导航，读最终 URL + 标题 + 正文确认是「内容/作品管理」列表）——
  //    ⚠ 教训（0915）：SPA 深链**别凭猜**，200 也不等于对。同日实测两条表内地址是错的：
  //      xiaohongshu `/new/note-manage/note` 是「你访问的页面不见了」（真路由 `/new/note-manager`，靠"点一下左侧菜单看地址栏"拿到）；
  //      channels `/platform/post/list` 不存在（真路由 `/platform/post/finderNewLifePostList`，取自适配器实际使用的路由）。
  zhihu: { url: 'https://www.zhihu.com/creator', note: '创作中心首页（0915 实测：创作中心**已开通**——旧结论「该账号类型无法开通」作废）。⚠ 账号名/url_token 各企业不同，一律用 `https://www.zhihu.com/api/v4/me` 现取，本说明不承诺任何账号名。0915 那句「个人号枫缪」**已作废**（1210 复核：示例企业A＝东莞市示例企业A有限公司、示例企业E＝东莞市示例企业E电子线缆有限公司）。创作中心里没有内容管理菜单：看已发文章/草稿箱用个人主页 `https://www.zhihu.com/people/<url_token>/posts`（左侧即「我的文章」+「草稿箱(N)」）；撰稿入口 `https://zhuanlan.zhihu.com/write`', verified: true },
  netease: { url: 'https://mp.163.com/subscribe_v4/index.html#/content-manage', note: '内容管理·全部（图文/视频/动态 + 全部状态：全部/已发布/未通过/审核中/待发布/处理失败）', verified: true },
  xiaohongshu: { url: 'https://creator.xiaohongshu.com/new/note-manager', note: '笔记管理（全部/已发布/审核中/未通过），左侧菜单第二项', verified: true },
  shunqi: { url: 'https://cp.11467.com/home/personal/index', note: '会员中心（0915 复核：免登录直开；正文首行是「企业全称【ID:数字】会员组:【…】」＋产品/新闻列表入口——**企业名与会员 ID 一家一个**，判据＝企业名与当前企业一致，ID 现取/查按企业基线，别照抄别家的值。0915 曾把示例企业A的会员 ID 写在此处，1210 已删：平台级说明只写方法不写值）', verified: true },
  douyin: { url: 'https://creator.douyin.com/creator-micro/content/manage', note: '内容管理·作品（全部/已发布/审核中/未通过 + 体裁/时间筛选 + 导出数据）', verified: true },
  channels: { url: 'https://channels.weixin.qq.com/platform/post/finderNewLifePostList', note: '视频号·作品列表（路由取自适配器实际使用值，实测可直开）', verified: true },
};

module.exports = { BACKEND_URL };
