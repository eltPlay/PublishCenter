# 发布中心（原 WorkBuddy 平台授权中心 / 发布中枢 PubHub）

> 0918 更名「发布中枢 PubHub」：本服务已跨 Agent 共用（WorkBuddy / Trae / Codex / Qoder / OpenChamber 等都能用其中的授权发文），名字不再绑单一 Agent。
> 0921 定名「**发布中心**」（用户：「中枢有点拗口，统一叫发布中心」），英文标 PubHub 一并去掉。
> 历史文档里的「授权中心」「9876 授权中心」「发布中枢」「PubHub」均指本服务。⚠ 改名要动五处：`public/index-unified.html` 的 title + h1 + sr-only + .brand-mark title + .foot，另加 `runtime/selfcheck.js` 第 7 节那条**按 `<title>` 认服务的正则**（漏改＝自检报黄「9876 被占用但不是发布中心页面」）。

> 发文前要先把各平台的登录态授权给本地浏览器。本服务统一管理多家企业、多账号的登录授权状态。
> **平台清单以 `platforms.js` 为准，现 15 个**：今日头条 / 百家号 / 知乎 / CSDN / 搜狐号 / 微信公众号 / 网易号 / 小红书 / 顺企网 / B站专栏 / 微博 / 快手图文 / 抖音图文 / 视频号图文 / 一点号。
> ⚠ 本节原先手写「共 14 平台」且列着 博客园/掘金/简书/开源中国/大鱼号 —— 那 5 个早已下线（0828 移除、适配器在 `_archive/202609/arch-fix-20260916/platforms-retired/`），同时漏了后来接入的小红书/快手/抖音/视频号。**这类手写清单必漂**（AGENTS.md 同一条铁律），要改平台请改 `platforms.js`，本行随之更新或干脆只留指针。

## 授权执行三态（1202）

9876 的授权执行权现在可以分阶段交给 `publish-pipeline/auth-service/`，**默认仍是 legacy，行为不变**：

| `AUTH_SERVICE_MODE` | 行为 |
|---|---|
| `legacy`（默认） | 9876 自己执行 `runAuth`/`quickCheck`/`revoke`；不向 auth-service 发请求 |
| `shadow` | 9876 旧路径照常执行；只读 auth-service `/auth/status` 并记日志，不复制写动作 |
| `primary` | 9876 优先调用 auth-service；服务连接拒绝/5xx/404 回退旧路径，4xx 与 start/revoke/cancel 超时不回退 |

相关环境变量：`AUTH_SERVICE_BASE`（只允许回环，默认 `http://127.0.0.1:9881`）、`AUTH_SERVICE_MACHINE`、`AUTH_SERVICE_ACCOUNT_CODE`。完整接口、与发布链共用的 publock 锁、DPAPI 运行身份和切换/回滚步骤见 `publish-pipeline/auth-service/README.md`。auth-service 默认 disabled，本轮不安装任务、不自动启动。

## 它能干啥

- **多企业并行**：1 个授权中心管 N 家企业（单活跃切换，避免互窜）
- **多账号自动适配**：你的电脑上有哪个 workbuddy 账号都成，无需额外配置
- **跨电脑迁移**：导出空白企业通用包；新机新增企业后重新授权，登录 Cookie 不跨机分发。已有部署通过安全解压保留自己的企业。
- **跨浏览器**：Edge / Chrome / Chrome for Testing 都能用（自动探测）
- **零外部依赖**：只用 Node + Playwright，登录态全在本地

## 安装步骤（任意电脑，任意账号）

### 1. 准备环境

- **Node.js 18+**（Windows / macOS / Linux 均可；workbuddy 自带 node 也行）
- **Playwright**：本服务依赖 playwright。若电脑里没装：
  ```bash
  cd publish-pipeline/auth-manager
  npm install
  ```
  （如果 npm 慢，可设镜像：`npm config set registry https://registry.npmmirror.com`）

### 2. 准备浏览器（任选其一）

| 浏览器 | 优先级 | 备注 |
|---|---|---|
| **Microsoft Edge** | ⭐ 推荐 | Win10/11 自带，最常见 |
| Chrome for Testing | 次选 | [下载页](https://googlechromelabs.github.io/chrome-for-testing/) |
| Chrome | 次选 | `C:/path/to/Program Files/Google/Chrome/Application/chrome.exe` |
| 系统 PATH 上的 chromium | 兜底 | `where msedge` 或 `where chrome` 应能查到 |

服务启动时会**自动探测**，按优先级选择第一个能用的，不需要手动改配置。

### 3. 启动服务

双击 `publish-pipeline/start-auth-manager.bat`（同类还有 `publish-pipeline/stop-auth-manager.bat`；两个 bat 都在 `publish-pipeline/` 下、不在 `auth-manager/`），或手动：

```bash
cd publish-pipeline/auth-manager
node server.js
```

看到 `auth-manager listening on http://127.0.0.1:9876` 就 OK 了。

浏览器打开 [http://127.0.0.1:9876](http://127.0.0.1:9876)，新机通用包第一次会**没有企业**——点「**新增企业**」后逐个平台点「**授权**」。新增企业立即可授权，无需重启；删除最后一家后仍为空白。

删除企业时会检查正在授权、检测和发布的任务；有占用则拒绝，空闲时只关闭该企业的浏览器。选择清理 profiles 后，清理失败会保留企业名单并给出错误；选择保留 profiles 则只删除登记与授权状态，企业配图文件均保留。行为回归见 `publish-pipeline/scripts/test-enterprise-lifecycle.js` 与 `publish-pipeline/scripts/test-enterprise-ui.js`（相对工作空间根）。

> ⚠ 服务绑 `127.0.0.1`，**不暴露给局域网/公网**，仅本机使用。

### 4. 跨账号使用

授权中心**不绑定 workbuddy 账号**——你的电脑登哪个 workbuddy 账号，它都能跑。多次重启电脑 / 切换 workbuddy 账号都不需要重新授权（因为登录态存在 `profiles/<企业>/<平台>/` 里）。

### 5. 页面按钮与只读接口（1119）

页面上的「窗口 / 看后台」与「查状态」都走本机 HTTP 接口，**只读、不发布、不改稿**：

| 接口 | 方法 | 做什么 |
|---|---|---|
| `/api/window` | POST `{enterprise, platform, home?}` | 弹出该企业×平台专属浏览器；默认落 `scripts/backend-urls.js` 的**结果核查页**（内容管理/草稿箱/作品管理），`home:true` 回平台首页 |
| `/api/platform-status?enterprise=X` | GET | 读**缓存**（服务端文件 `auth-state/platform-status-cache.json`），返回 `supported`（已接入自动查询的平台）、`clientScope`（客户机承接）、`authorized`（登记簿授权位）与 `cache`；进入发布进度时调用，秒回 |
| `/api/platform-status` | POST `{enterprise, platform}` | 跑一次探针（`scripts/platform-status.js`，子进程，最长 150 s），同企业×平台并发请求共享同一次查询；成功/失败都写缓存并返回 `{ok, result:{rows,error,fetchedAt}}` |

门禁：客户机承接的企业×平台回 **403**（「请到该机器的 9876 查」）；登记簿未授权回 **403**；该平台正在发布/持锁时探针拒查（`result.code=4`）。查询只关自己新建的标签页，不会关掉人工正在看的窗口。探针与平台判据正本＝`publish-pipeline/lib/platform-status.js`（自测 `--selftest`），文档见 `规范/发布管线-9876与实例.md`「平台后台状态查询」节。

## 跨电脑迁移（⚠ 已下线 0908——下方步骤仅存档勿用）

> **作废原因（0904 实测定论）**：Windows 按「用户+系统」用 DPAPI 加密 Chrome Cookie，跨电脑/重装系统后主密钥更替，profile Cookie 必然解不开（实测六个平台同时报未登录）；`auth-state` 又只是状态登记簿（无任何凭证），搬过去同样没用。migrate-export/import 两脚本已移至 `_archive/202609/deprecated-migrate-scripts/`。⚠ **1014 超期归档清除：原件已不在盘上**（`_archive/` 既不入 git 也不随整体包，清除后不可回滚）——本行只作历史取证，别再去找那个文件；要恢复同类能力得重写。下面整段命令是**当年步骤的存档**，现在照着跑必然「找不到文件」——要跨机搬登录态请先读 `规范/发布打包与迁移.md`「系统重装/新机依赖恢复清单」节的 DPAPI 定论（凭据不随包、换机后逐平台重新授权），别再走这条路。
> **现行方式**见工作空间 AGENTS.md「工作区打包/迁移约定」：代码小版本更新 →「打更新包」增量包；整机迁移/新机首次部署 →「打整体包」全量零下载 zip（9876 页面「导出整体包」按钮可直接浏览器下载）；迁移后唯一必做的人工步骤 = 9876 逐平台重新授权。

把 A 电脑已授权的企业搬到 B 电脑：

### A 电脑：导出

```bash
cd publish-pipeline/auth-manager
node scripts/migrate-export.js
# 默认输出到桌面 auth-center-export-<时间戳>.zip
```

或指定路径：

```bash
node scripts/migrate-export.js C:\path\to\example_a-auth.zip
```

zip 里包含：
- `enterprises.json` — 企业列表（`geoBackends` 另记 GEO 每日状态取数用哪套后台/报表短名；未登记＝无 GEO 账号，`工具脚本/geo_daily_status.py` 会跳过）
- `auth-state/<企业>.json` — 各企业的"已授权"状态机（URL、过期时间等）
- `profiles/<企业>/<平台>/*` — Chrome profile（**含 cookie**，让目标电脑可直接"秒登"）

### B 电脑：导入

把 zip 拷到 B 电脑（任意目录），然后：

```bash
cd publish-pipeline/auth-manager
node scripts/migrate-import.js <zip路径>
```

脚本会：
1. 解压到临时目录
2. 覆盖/合并 `enterprises.json`、`auth-state/<企业>.json`、`profiles/<企业>/<平台>/*`
3. 提示你重启 `auth-manager` 服务

完成后打开 [http://127.0.0.1:9876](http://127.0.0.1:9876)，**所有企业 + 授权状态都在**，无需重新登录。

> ⚠ Cookie 的有效期由各平台决定（通常 7-30 天，见 UI 上"预计到期 YYYY-MM-DD"）。如果导入后某平台提示"未登录"，重新点一下「授权」即可。

### 太麻烦就跳过

如果你不在多电脑间来回切换，**完全不需要跑 migrate-export/import**——本服务 100% 本机存储，不会丢数据。

## 常见问题

**Q：启动时报"未找到 Edge 或 Chrome"**
A：（⚠ 0905 修订：Edge 已从探测链整体移除，配 Edge 路径会被拒绝；现优先级 = chromePath > 系统 Chrome > PATH。）工作空间已自带 Chrome for Testing（chrome-win64/），新机从整体包解压后即有。旧探测路径记录：`C:/path/to/Program Files (x86)/Microsoft/Edge/Application/msedge.exe`、`C:/path/to/Program Files/Microsoft/Edge/Application/msedge.exe`、`C:/path/to/Program Files/Google/Chrome/Application/chrome.exe` 等；如果都装在奇怪路径，可在 `publish-pipeline/config.json` 里加 `"browser": "你的浏览器.exe 绝对路径"`。

**Q：启动时 npm install 巨慢**
A：用国内镜像：`npm config set registry https://registry.npmmirror.com`，再 `npm install`；或直接用 workbuddy 自带的 node + 内置 playwright（路径：`C:/path/to/file<你>/.workbuddy/binaries/node/browseruse/node_modules/playwright`）。

**Q：换 workbuddy 账号后 cookie 会丢吗？**
A：不会。Cookie 存在 `profiles/<企业>/<平台>/` 里，跟 workbuddy 账号无关。重装系统或换电脑才会丢（Windows DPAPI 按「用户+系统」加密，0904 实测）——丢了就到 9876 重新授权；原「迁移脚本」已下线（见「跨电脑迁移」节）。

**Q：可以远程用吗（局域网/手机访问）？**
A：本服务**绑 127.0.0.1**，仅本机能访问。需要远程访问请改 `server.js` 的 `PORT` 监听为 `0.0.0.0`，但要自己加鉴权，本服务默认零鉴权。

**Q：暂停/恢复时检测到登录态过期，怎么办？**
A：UI 上点「**检查**」按钮重新验证；如已过期（红色）则重新点「**授权**」登录一遍。

## 文件结构

```
publish-pipeline/
├── auth-manager/
│   ├── server.js              # HTTP 服务（端口 9876）
│   ├── platforms.js           # 平台配置（端口/URL/检测正则）；个数以该文件为准（现 15）
│   ├── store.js               # 企业 + 授权状态 持久化
│   ├── enterprises.json       # 企业列表
│   ├── auth-state/<企业>.json # 各企业的授权状态
│   ├── lib/
│   │   └── browser-path.js    # 浏览器探测（Chrome/PATH；Edge 已整体移除，0922 见「常见问题」Q1）
│   ├── scripts/               # 空目录；migrate-export.js / migrate-import.js 0908 归档、**1014 超期清除**（原件已无，勿再引用）
│   ├── public/index-unified.html  # Web UI 正本（企业切换器 + 全部平台卡片）；⚠ 同目录 index.html 是 0914 前的遗留副本，不下发，勿改
│   └── package.json           # npm 依赖（playwright）
├── start-auth-manager.bat     # 一键启动 + 开浏览器（在 publish-pipeline/ 下，不在 auth-manager/）
├── stop-auth-manager.bat      # 停止服务
├── config.json                # 浏览器路径 + 行为节流
├── lib/
│   ├── driver.js              # Chrome 生命周期（被 server.js + index.js 共用）
│   ├── helpers.js             # 人类化输入/正文注入/封面上传/墙检测
│   ├── login.js               # 登录态检测（不导航，只读）
│   └── state.js               # 断点续传 progress.json
└── profiles/<企业>/<平台>/    # Chrome profile（cookie + cache）
```

## 数据完全本地

- 没有任何云端依赖
- 没有任何账号 token 上报
- 不向 workbuddy 服务器同步企业/授权数据
- 纯本地 JSON + Chrome profile 文件
