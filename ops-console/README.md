# 发布中心 · 只读状态台（ops-console）

公司机旧发布中心的第一阶段只读展示层：**不接数据库、不碰发布链路、不写任何状态文件**。后端是 Node 内置 `http`（零框架、零依赖），前端是本地 vendored Vue 3（无构建步骤），由同一个进程静态托管。

> 只反映**公司机本地文件**，不是三机聚合，也没有下发/重试/授权写操作。

## 启动

在仓库根目录：

```bat
node ops-console\server.js
```

或：

```bat
cd ops-console
npm start
```

默认地址：**http://127.0.0.1:9896/**

| 配置 | 默认 | 说明 |
|---|---|---|
| 端口 | `9896` | `--port 9897` 或环境变量 `OPS_CONSOLE_PORT`；拒绝 9876 / 9881 / 9548 / 9549 / 9890 / 9891 / 9877 |
| 监听地址 | `127.0.0.1` | `--host` 或 `OPS_CONSOLE_HOST`；非回环地址会打印警告 |
| 工作空间根 | 仓库根 | `--root` 或 `OPS_CONSOLE_ROOT` |
| 授权中心地址 | `http://127.0.0.1:9876/` | `--auth-url` 或 `AUTH_MANAGER_URL` |
| 启动自检 | — | `node ops-console/server.js --check`：必需数据源异常时退出码 1 |

正常启动会先做一次自检（数据源存在性、JSON 可解析、日志目录、9876 可达性），然后打印地址。自检只 stat/read，不创建、不修复、不写文件。

## 目录结构

```text
ops-console/
  server.js                 # CLI、端口校验、启动自检、HTTP 启动/退出
  src/
    app.js                  # 路由、静态托管、CSP、只读 405、查询参数
    auth-manager.js         # 9876 可达性 + iframe 响应头探测（不代理）
    source-defs.js          # 数据源白名单（固定相对路径 / 日志文件名正则）
    sources.js              # 只读 JSON 读取 + mtime/size 缓存
    selfcheck.js            # 启动自检与 /api/health
    sanitize.js             # URL / 日志行脱敏（token、cookie、签名）
    common.js               # 本地日期、台账时间解析、数值夹取
    parsers/
      progress.js           # 总览、任务组、失败/重试
      ledgers.js            # daily-run-log*.json 合并
      shadow.js             # shadow-ledger 对账结论
      quotas.js             # cron 目标/配额归一化
      logs.js               # pipeline-YYYYMMDD.log 尾部读取
      dashboards.js         # 每日看板输出扫描 / 预览资源解析
  public/                   # 无构建：index.html + app.js + styles.css
    vendor/vue.global.prod.js  # 本地 vendored Vue 3.5.45（MIT，来自 Hub node_modules）
  test/
    fixtures/ws/            # 解析器/服务端测试夹具（独立小工作空间）
    parsers.test.js
    auth-manager.test.js
    server.test.js
```

## 数据源映射

| 数据源（只读） | 用途 | API / 页面 |
|---|---|---|
| `publish-pipeline/progress.json` | 条目状态、今日完成、任务组、失败/重试/阻断 | `/api/overview`、`/api/batches`、`/api/failures` |
| `publish-pipeline/daily-run-log.json` | 日运行台账（主） | `/api/overview`、`/api/batches` |
| `publish-pipeline/daily-run-log-night.json` | 夜班台账 | 同上 |
| `publish-pipeline/daily-run-log-example_b-standalone.json` | 示例企业B独立班台账 | 同上 |
| `publish-pipeline/daily-run-log-example_e-selfmedia.json` | 示例企业E自媒体班台账 | 同上 |
| `publish-pipeline/out/daily-runner/shadow-ledger.json` | 影子对账：最近结论、门禁失败、偏差节次 | `/api/overview`（对账卡片） |
| `publish-pipeline/example_b-batch-ledger.json` | 示例企业B docx 批次↔日期/订单 | `/api/batches` |
| `publish-pipeline/cron/*-daily-target.json`、`example_e-selfmedia-plan.json` | 各企业日目标 / 年度计划（仅机器目标值） | `/api/quotas` |
| `publish-pipeline/out/pipeline-YYYYMMDD.log` | 近期运行日志尾部 | `/api/logs` |
| `产物库/文档/_运营/看板/每日看板-YYYYMMDD.html`（含 `<YYYY-MM>/` 月目录） | 每日看板文件、大小、生成时间；可选指标取 `publish-pipeline/out/dashboard-YYYYMMDD.json` | `/api/dashboards`、`/daily-dashboard/<YYYYMMDD>/` |

配额解析**不输出** `note`、`pausedReason`、`credentialFile`、`poolIndex` 等自由文本/路径，只保留企业、账号、产品/新闻目标、暂停标记、年度计划字段。

## API

所有接口只接受 `GET` / `HEAD`，没有 POST/写接口；其他方法返回 `405`。响应 `Cache-Control: no-store`。

| 接口 | 说明 | 参数 |
|---|---|---|
| `GET /api/health` | 服务状态 + 数据源自检 | — |
| `GET /api/overview` | 总览：进度摘要、今日台账、对账、源健康 | — |
| `GET /api/batches` | 日运行台账（批次）+ 任务组 + 示例企业B批次 | `limit`(1-300)、`enterprise`、`q`、`status` |
| `GET /api/failures` | 失败/重试/阻断列表 | `status=failed\|retry\|blocked`、`enterprise`、`limit`(1-500) |
| `GET /api/quotas` | 目标/配额归一化 | — |
| `GET /api/logs` | 日志文件列表 + 尾部 N 行 | `file`（必须是白名单文件名）、`limit`(1-1000) |
| `GET /api/dashboards` | 每日看板文件列表 + 缺失日期 + 生成命令提示 | `days`(1-60，默认 14) |
| `GET /daily-dashboard/<YYYYMMDD>/` | 同源 iframe 预览（HTML 链接参数脱敏；相对资源按同目录解析） | — |
| `GET /api/dashboards/download?date=YYYYMMDD` | 下载看板（attachment，与预览一样做链接脱敏；磁盘原件不动） | `date` |
| `GET /api/auth-manager` | 9876 可达性 + 嵌入策略 | `probe=1` 强制重新探测 |

## 每日看板

输出目录（只读扫描）：`产物库/文档/_运营/看板/`

- 平铺：`每日看板-YYYYMMDD.html`（`day_dashboard.js` 默认落点）
- 月目录：`<YYYY-MM>/每日看板-YYYYMMDD.html`（`board_daily.js` 落点）
- 同日期多份时按 mtime 取最新（mtime 相同优先月目录），列表标「另有 N 份副本」

页面按日期倒序列出：日期、状态、文件名、大小、生成时间、关键指标（若 `publish-pipeline/out/dashboard-YYYYMMDD.json` 存在，取 `overall` 与 `kpi.created/published/failed`）。已生成行支持同源 iframe 预览、新窗口打开与下载；未生成日期显示「未生成」，点「生成方式」查看命令提示，**状态台不会执行**：

```bat
runtime\node\node.exe publish-pipeline\scripts\day_dashboard.js --date YYYY-MM-DD
runtime\node\node.exe publish-pipeline\scripts\daily_dashboard_cron.js --date YYYY-MM-DD
```

计划任务：`PublishCenter-DailyDashboard`（每日 08:40）。总览顶部复用最新看板的日期/级别/创作/发布/失败摘要，不另建指标数据源。

预览说明：看板是单文件、数据内嵌、零外部依赖；预览路由以 `/daily-dashboard/<YYYYMMDD>/` 为基址，若看板以后引用相对 `assets/...`，会从同一输出目录只读解析（扩展名白名单 + 路径包含检查）。预览与下载都会对 `href/src` 中的 `pv_sig/pv_exp/token` 等 query 做展示脱敏；磁盘上的看板原件不被修改。

## 账号授权入口（9876）

看板只做**入口**，不修改 9876、不代理它的页面、不读取/保存它的登录态：

1. 服务端探测 `AUTH_MANAGER_URL`（默认 `http://127.0.0.1:9876/`）的 HTTP 状态与响应头；
2. 没有 `X-Frame-Options` / CSP `frame-ancestors` 拦截时，**优先 iframe 嵌入**（当前公司机 9876 实测允许嵌入）；
3. 9876 声明 `DENY` / `SAMEORIGIN` / `frame-ancestors 'none'` 等禁止嵌入时，**降级为「新窗口打开 9876」链接**；
4. 9876 没在跑时，页面显示「不可达」+ 启动方式：

   ```bat
   publish-pipeline\start-auth-manager.bat
   ```

状态台不会代启 9876；嵌入页始终同时提供「新窗口打开」兜底（浏览器自身策略或页面脚本仍可能阻止嵌入）。

## 只读与安全边界

- **无写接口**：只做 GET/HEAD；不写 progress、台账、日志、数据库。
- **固定白名单**：JSON 源是固定相对路径；日志文件名必须匹配 `pipeline-YYYYMMDD.log` 且只是 `publish-pipeline/out/` 的直接子文件，用户输入不会拼进文件系统路径。
- **静态路由白名单**：只托管 `public/` 下 5 个已知文件，其余路径 404；无目录浏览。
- **脱敏**：URL 会删除 `pv_sig`、`pv_exp`、`token`、`cookie`、`authorization` 等 query；日志行会抹掉 Cookie/Authorization/Bearer/签名参数后再输出。页面不展示任何 token/cookie。
- **绑定**：默认 `127.0.0.1`；只读接口没有鉴权，不建议暴露到局域网/公网。
- **CSP**：`default-src 'self'`、`frame-src` 仅包含 9876 origin、`frame-ancestors 'none'`，我方页面禁止被嵌入；`script-src` 含 `'unsafe-eval'`，原因是 Vue 全局构建在浏览器内编译模板（无构建步骤的代价）。
- **零依赖**：不新增 npm 包；Vue 文件随目录提交，不依赖 CDN。

## 测试

```bat
cd ops-console
npm test
```

等价于 `node --test test/parsers.test.js test/auth-manager.test.js test/server.test.js`（Node 20+），当前 24 个用例，覆盖：

- progress 总览/今日计数/任务组分组/失败列表/URL 脱敏；
- 多本 daily-run-log 合并、今日行、备注脱敏；
- shadow-ledger 最近结论与偏差节次；
- 两种配额结构归一化，断言 note/凭据路径/手机号不出现在输出；
- 日志尾部、白名单拒绝、Cookie/Bearer/签名脱敏；
- 每日看板两种落点扫描/日期去重/缺失日期/指标 JSON，预览脱敏、相对资源、下载与路径遍历；
- 9876 探测：无响应头=允许、DENY/SAMEORIGIN/CSP none=拒绝、白名单来源=允许、不可达、跟随重定向；
- HTTP：总览/批次/失败/配额/日志、POST 405、路径遍历 404、静态资源、CSP/XFO、HEAD 空 body。

## 已知限制

- **单机**：只读公司机本地文件；其它机器的数据不会出现，也不是三机聚合。
- **快照**：数据源是「最后一次写入」的 JSON；没有历史版本，不补算缺失的客户行。
- **progress 语义**：任务组按 `企业:任务ID` 从 key 派生；任务 ID 本身不一定等于业务批次，业务批次以日运行台账为准。
- **日志**：只读尾部（最多 512 KB），超长文件会丢掉被截断的首行；不做全文检索。
- **每日看板**：只扫描 `产物库/文档/_运营/看板` 的 HTML 与同目录静态资源；预览与下载都会脱敏链接参数；未生成日期只提示命令，状态台不执行生成、部署或推送。
- **时间**：今日判定用服务器本地时区（公司机即 Asia/Shanghai）。
- **授权入口**：只根据响应头判断可否嵌入；若 9876 页面脚本自行 frame-bust，iframe 会空白，请用「新窗口打开」。9876 的真实登录态与授权操作完全在 9876 内部，状态台不参与。
- **首阶段未接入根目录门禁/文档索引**：按任务约束不改现有门禁与规范文档；新目录默认可被现有根目录白名单检查视为新增项，后续纳入时再更新对应清单。
- **端口**：默认 9896；若被占用请换端口，启动会明确报 `EADDRINUSE`。

## 后续接数据库 / 下发的位置

1. **数据层替换**：`src/sources.js` 的 `loadJson()` 是唯一读入口，`src/parsers/*` 是纯函数。接 PostgreSQL 时新增 `src/sources-db.js`，保持每个 parser 的输入结构不变，`app.js` 按数据源 id 选择本地文件或 DB。
2. **API 扩展**：`src/app.js` 的 `handler` 是路由唯一入口；新增查询接口仍应保持只读，写操作/下发应放到**独立服务**（如 Hub API），不要让这个无鉴权状态台承担写能力。
3. **9876 入口**：`src/auth-manager.js` 只探测；若未来 Hub 接管授权中心，只需把 `AUTH_MANAGER_URL` 指向新地址，不要在此服务内合并登录态。
4. **三机聚合**：建议由 Hub/DB 汇总各机器上报，再给状态台提供只读查询源；不要把远程拉取塞进本服务的请求路径。
5. **前端**：`public/app.js` 单文件 Vue 应用；若后续需要构建步骤，再拆组件并移除 `'unsafe-eval'` CSP 例外。
