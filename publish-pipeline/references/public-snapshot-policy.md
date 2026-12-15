# 公开快照与 PII 规则（1214 建）

本文件是公开快照的**人读规则**；机器判据与显式排除清单的正本在
`publish-pipeline/references/public-snapshot-policy.json`，检查器是
`publish-pipeline/scripts/check_public_snapshot_pii.js`。同一件事只允许改一处正文，
改规则先改 JSON，再同步本页与检查器。

## 1. 一句话

公开快照只导出**必要业务信息**（代码、规则、通用脚本）；**客户隐私**与**纯记录**默认不进；
`publish-pipeline/hub/` 按用户 1214 决定不进入公开快照；导出后必须跑检查器，红了不传。

## 2. 三级分类（路径前缀为准）

| 级别 | 含义 | 典型路径 | 默认进公开快照 |
|---|---|---|---|
| 必要业务信息 | 代码、规则、通用脚本、契约 | `publish-pipeline/`（除下方排除）、`规范/`（除客户专项册）、`工具脚本/`、`AGENTS.md`、`README.md`、`.workbuddy/skills/` 的通用脚本 | 是（仍需过检查器） |
| 客户隐私 | 客户资料、成稿、配图、客户专项规则、客户账号卡 | `知识库/`、`产物库/`、`企业配图/`、`.workbuddy/skills/geo-article-publish/references/`、`规范/示例企业B-口径与官媒任务.md`、`规范/示例企业A官网发文流程.md`、`publish-pipeline/customers/`、`publish-pipeline/sites/` | 否 |
| 纯记录 | 记忆、归档、会话交接、发布记录 | `.workbuddy/memory/`、`.workbuddy/qoder-cn-backup/`、`产物库/文档/_归档/`、`产物库/文档/Agent记忆库*`、`CHANGELOG.md` | 否 |

分类顺序：先 `record`，再 `customer`，其余为 `business`。`产物库/` 下只有 Agent 记忆库与
`_归档/` 属纯记录，其余（企业成稿、批次、日报）属客户隐私。

## 3. 显式排除清单（导出器必须遵守）

正本＝`public-snapshot-policy.json` 的 `publicSnapshot.forbiddenAlways`，要点：

- 运行状态与凭据：`publish-pipeline/{progress*,input,out,profiles,auth-state,secrets,update-packages,customers}`、
  `cookies*.json`、`credentials*.json`、`cred*.json`；
- 未公开系统：`publish-pipeline/hub/`；
- 客户资料：`产物库/`、`知识库/`、`企业配图/`；
- 记录与介质：`.workbuddy/memory/`、`.workbuddy/qoder-cn-backup/`、`_archive/`、`临时文件/`、
  `发布更新包/`、`导出整体包/`；
- 二进制/依赖：`runtime/`、`chrome-win64/`、`node_modules/`——**例外**是
  `runtime/selfcheck.js` 与 `runtime/setup-env.ps1`（代码快照的一部分）。

## 4. 账号真值与别名

3 个后台登录账号（用户名即手机号）的真值只存本机
`publish-pipeline/secrets/backend_accounts.json`（`.gitignore` 的 `publish-pipeline/secrets/` 覆盖，
不入库、不进整体包/更新包）。文档/代码只引用别名：

- `backend-example_a-geo`（示例企业A GEO）
- `backend-example_b-geo`（示例企业B GEO）
- `backend-example_a-website`（示例企业A官网）

`.workbuddy/skills/geo-article-publish/scripts/geo_login.js` 的号码一律从
`.workbuddy/skills/geo-article-publish/references/geo_accounts.json` 现读（该文件同样被
`.gitignore` 覆盖）；本文件不再写号。历史 `progress.json` 里的公众号 token 属**另案**：
公开快照只取工作树子集、不带 `.git` 历史；历史净化未做前，不要把 `.git` 目录或整仓归档当公开物。

## 5. 1214 分级统计（现算命令，别手抄）

```bash
runtime\node\node.exe publish-pipeline\scripts\check_public_snapshot_pii.js --classify
```

判读口径：**只看命令当次输出，不拿本页数字当基线**。1214 首次实测（约 54xx 个受控 md）的形态是：

- 必要业务信息：手机号形态 0 个；后台账号真值 0 个。
- 客户隐私：约 100 个 md 含手机号形态（约 349 处）；1 个含后台账号真值。
- 纯记录：约 32 个 md 含手机号形态（约 136 处）；13 个含后台账号真值。

合计约 132 个 md 有手机号形态（客户 100 + 记录 32）。早先粗扫说 136，差在测试夹具白名单
（`allowPhones`）与数字边界匹配。md 总数与各级计数会随文档增删变化，导出验收只以
第 6 节 `--root` 的退出码为准。

## 6. 导出与验收

1. 导出器按第 3 节排除清单生成快照（工作树子集，不带 `.git`）。
2. 跑：
   ```bash
   runtime\node\node.exe publish-pipeline\scripts\check_public_snapshot_pii.js --root <导出目录>
   ```
3. 退出码 0 才允许上传；红了按输出的路径逐项处理（排除、脱敏或登记 `allowPhones`，后者只允许
   测试夹具，且必须写明原因）。
4. 检查器自测：`... check_public_snapshot_pii.js --selftest`——能红（假手机号/假账号/排除路径）
   也能绿；改检查器后先跑它。
