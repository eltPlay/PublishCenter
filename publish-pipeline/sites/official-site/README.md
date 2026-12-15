# sites/official-site —— 示例企业A官网（example.com / 阿里云「云速成建站」）自动发文

**这套东西是独立的一条发布链路，别和另外两套混：**

| 链路 | 位置 | 形态 |
|---|---|---|
| 发布中心 15 平台 | `publish-pipeline/`（index.js + platforms/*.v4.js） | 浏览器 page + CDP |
| GEO 官网（geo.example.com） | `.workbuddy/skills/geo-article-generator/` | 浏览器 page（端口 9222） |
| **公司官网 example.com（本目录）** | `publish-pipeline/sites/official-site/` | **纯 HTTP + 自管 Cookie** |

## 为什么是纯 HTTP

站点后台主机 `966060767yjt.hz.cqstream.com` 在 chrome-win64 里**一律打不开**
（`net::ERR_BLOCKED_BY_CLIENT`，新旧 profile 都复现、无 Chrome 策略），而同机 curl/node 直连正常、
`ac.hz.cqstream.com` 与 `www.example.com` 用浏览器正常。所以发文全走 node 内置 fetch + 自管 Cookie；
浏览器只在「人工过一次验证码」时用（那时只访问 ac.hz.cqstream.com，是通的）。

## 用法

```bat
:: 1) 登录态检查
runtime\node\node.exe publish-pipeline\sites\official-site\publish.js check

:: 2) 未登录时二选一：
::    a. 人工过验证码（推荐；弹出可见窗口、账密已代填，人只输验证码）
runtime\node\node.exe publish-pipeline\sites\official-site\browser-login.js

::    b. 让 agent 读图（agent 把图读出来写进 临时文件\official_captcha_code.txt）
runtime\node\node.exe publish-pipeline\sites\official-site\publish.js login

:: 3) 发文（建稿 + 正文穿插配图 + 触发整站发布）
runtime\node\node.exe publish-pipeline\sites\official-site\publish.js publish --input 产物库\文档\官网内容批次\website_content_YYYYMMDD.json
```

参数：`--skip N` 跳过前 N 条 · `--limit N` 只发 N 条 · `--dry-run` 只传图拼正文不建稿 · `--force` 忽略断点重发。

## 文件

| 文件 | 作用 |
|---|---|
| `publish.js` | 主入口：`check` / `login` / `probe` / `publish` |
| `lib/run-publish.js` | 发文编排与判定（1102：建稿 `created` / 上线 `done` 两态，报告任何路径都落盘） |
| `browser-login.js` | 人工过验证码登录 + 导出浏览器 Cookie 给 HTTP 复用 |
| `lib/session.js` | 会话层：Cookie jar（按域隔离）、HTTP 客户端、门户→站点后台会话、验证码登录 |
| `config.json` | 账号密码与站点参数（**含密码，已排除出整体包**） |

## 复用了发布中心的哪些库

断点 `lib/state.js`（键 `<标题>:official_site`，落 `out/official_site/progress.json`）。**两态（1102 起）**：
`created`＝建稿成功但未证明上线，重跑**只补整站发布、绝不重复建稿**；`done`＝`publishSite` 回报完成
**且** `LoadNewsList` 里这篇是已上线。`created` 的批次退出码为 1（`--force` 忽略断点强制重发）·
发布锁 `lib/publock.js`（`<企业>/official_site`，与 9876 手工触发互斥）·
配图压缩 `lib/helpers.js shrinkImageIfNeeded`（站点上传上限 10MB，脚本按 9.5MB 预压）。

**没有**复用发布中心的适配器契约（`publish(page, item, ...)` 强制要浏览器 page）——将来若出现
第二个非浏览器站点，再把「传输层」抽象进引擎、把本站注册成正式平台，届时本目录可整体搬迁。

## 三条硬约束（改代码前先读，都是实测踩出来的）

1. **必须先门户、后站点域**：站点后台未登录时会 302 到门户登录页，那个响应会下发**已过期的 `acUser`**，
   等于把门户登录态清掉。所以任何碰站点域的动作都要排在 `followAdminEntry()` 之后。
2. **Cookie jar 必须按域隔离**：门户与站点后台会发同名 Cookie（`SiteStamp`/`SCD.AUTH`/`LoggedInToken`/
   `Scd.customer`），站点域给未登录请求回 `NoCookie`，扁平 jar 会覆盖门户令牌。
3. **拼 headers 别写 `Object.assign({headers}, opts)`**：`opts.headers` 会把拼好的 `Cookie` 整段顶掉，
   现象是「登录了却一直说未登录」。

## 站点接口（全部实测）

- 传图 `POST /Admin/Picture/BatchUpload`（multipart：`categoryId=0`、`waterPos=0`、`waterUrl=`、`file`）
  → 返回 `//nwzimg.wezhan.cn/contents/.../images/<id>`（协议相对，正文里补 `https:`）
- 建稿 `POST /Admin/News/CreateNews`（**新建用 CreateNews，改稿才 EditNews**）→ `{IsSuccess, NewsId}`
- 整站发布 `POST /Admin/SitePublish/PublishSitePages` → 轮询 `GET /Designer/SitePublish/GetPublishStatus`
  到 `{"Status":1,"ExecuteMessage":"远程发布完成"}`
- 核验列表 `POST /Admin/News/LoadNewsList`（`page/rows/sort=Id&order=desc`）→ `rows[].StatusDesc=已上线`
