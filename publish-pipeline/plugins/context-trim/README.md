# context-trim —— OpenCode V2 上下文裁剪插件（落地说明）

一句话：在每次模型请求**发出之前**，把已经没有信息价值的旧工具输出换成一句中性中文说明。只改发出去的那个请求体，不改落盘历史，不往模型上下文注入任何标记。

判据与来历的**正本**＝`产物库/文档/opencode上下文裁剪插件-设计-20260929.md`（下面简称「规格」）。本文件只写落地版：怎么接、每个配置键调了会怎样、怎么回滚、验到哪一步了。**两处口径冲突一律以规格为准。**

## 一、这是什么

- 一个自研 OpenCode V2 插件，零外部依赖、零跨请求状态、零副作用（不写文件、不注册工具、不联网、不读会话库）。
- 目录构成与分工：
  - `index.ts` —— 接线层：注册 `ctx.session.hook("context")`、按 mtime 热加载配置、fail-open、每次 hook 调用打**恰好一行**日志（格式与字段合同见 §四，§六 的冒烟测盯着它）。判定与写动作一概不在这里。
  - `trim.ts` —— 判定内核：纯函数、**零 import**（连 node 内置都不 import，这样 Node 的离线夹具测与宿主的 Bun 加载器吃的是同一份代码）。阈值默认值 `DEFAULTS`、规则表 `decide()`、唯一的写动作 `apply()` 都在这。
  - `context-trim.jsonc` —— 配置正本（入 git、随整体包/U 盘走，不含任何 key）。
  - `test-context-trim.mjs` —— 离线夹具测（不起 OpenCode、不花模型调用）。
  - `check-compat.mjs` —— 编译期形态守卫（规格 §9.3：宿主 v2 `Plugin` 的 `{id, setup}` 对照、我们的导出形态与 import 白名单、`ctx.session` 一面明说 `NOT COVERED`；1008 追加四条静态守卫：`trim.ts` 零 import／正本死旋钮差集／两句说明句硬要求（正本未写 `note` 时改判 `DEFAULTS.note` 并在输出里明说，不再整块静默跳过）／`skipped=` 与 `cfg=` 词表对账）。退出码与跑法见 §六 末条；`runtime/selfcheck.js`「1v」每次自检跑夹具测＋本守卫＋`--selftest`。**1017 起 1v 不按退出码分类**：本机没有宿主 v2 类型时守卫恒退 2，退出码分不出「漂移」与「没输入」，判据改成读它吐出的 FAIL 行——只吐「宿主类型缺失」＝宿主面无输入，记**黄**；任何其他 FAIL＝漂移，记红；一行判据都读不到＝记红（fail-closed，三条没松）。
- 刀口与写动作：`ctx.session.hook("context")` 的 `event.messages` 里，把某个 `tool-result` part 的 `result.value`（字符串）换成另一句更短的中文说明。**不增删 part、不改 `result.type` 这个判别字段、不动其它任何字段**，所以工具调用—结果配对不可能断开。规格 §二 的两条硬要求（零标记注入／不改落盘历史）与 §三 的写落点论证都在规格里，此处不复述。
- 规则五条（判据全文＝规格 §四）：**R4 水位＋量化档线**（唯一的出手闸门）、R1 冷输出＝档线以下、R2 同参重复、R0' 整请求门槛、R0 体积门槛。代码落点依次是 `decide()` 里 `windowCharsOf()` 的水位判定与随后的档线循环（`Decision.cut`＝本轮的档线序号）、`groupKeyOf()`、`decide()` 开头的 `minRequestChars` 判定、`minCharsToTrim` 判定。
- **旧口径「年龄 > `staleTurns`」与 `staleTurns` 键已于 1009 晚间删除**（计划 V2 Task 2；单位＝工具轮，本机读完三个大文件本身要 12–18 轮 ⇒ 还在用的输出被判冷，是真机判负的两条根因之一）。现行档线的单位是**本轮 completed 工具结果的条数**（结构量）：插件从不增删部件 ⇒ 条数与「我们是否省略过」无关，把已裁的树回喂也算得同一条线——用字符量当档线就会自己把线挪走。
- **不做的事**（规格 §十一 末条）：不改写 assistant 文本、不删消息、不动 `system`、不注册工具、不做模型侧摘要、不接第三方代理、不留跨请求状态。失败的工具结果一律不动（本机它也是 `tool-result`，只是 `result.type` 不是 `text`，要动就得改判别字段＝违反上面那条写落点约束）。

## 二、怎么接

1. 全局 `opencode.json` 的 `plugins` 数组加一行**绝对路径**，与 `handoff-on-compact`／`xlsx-preview` 同规矩：

   ```jsonc
   "D:\\path\\to\\workspace\\publish-pipeline\\plugins\\context-trim",
   ```

   配置正本躺在 `publish-pipeline/opencode-client-config/opencode.json`，同步到宿主全局配置位的流程见 `规范/发布管线运维.md`。**1009 真机五步跑完、Step 5 判负 ⇒ 现在不接线**：正本里这行已注释（句注「复测通过前勿解开」），判负数据与修复候选见 §六；规则修复并复跑 Step 5 通过后才谈接线。
2. 为什么躺在 `publish-pipeline/plugins/`：入 git、随整体包/U 盘走，且不占工作空间根目录的 `.opencode/`（那是宿主自动加载位，但会让 `selfcheck` 报「根目录出现白名单外条目」）。
3. 导出形态是**合同**：`export default { id: "context-trim", setup(ctx) }`（普通对象）。
   - ⚠ 绝不 `import { Plugin } from "@opencode-ai/plugin"`：0926 实测该包在工作空间解析不到，失效形态是一行 `failed to load plugin` 之后**什么都不发生**。`index.ts` 只允许 `node:fs/promises`、`node:path`、`node:url` 与 `./trim.ts`。
   - ⚠ 也不要写 V1 的函数式默认导出（`export default server`）：V2 加载器直接拒，报 `Missing key ["default"]["setup"]`。
4. 换机／搬目录要改的**两处**（属既有「换机三类绝对路径」约定，规格 §十一）：① 上面那行插件绝对路径里的工作空间根；② `context-trim.jsonc` 里 `disabledFor` 的前缀。两处一批改，改完必须重启后台服务。
5. 客户机不需要单独配一份「关掉」：`disabledFor` 命中该机器的工作空间前缀就自动不裁，公司机不在名单内照常生效——**默认开**与**客户机不开**共用同一份正本。（`enabled:false` 会把公司机也跟着关掉，故不采用。）

## 三、配置键逐条（正本＝`context-trim.jsonc`）

正本里没写的键走 `trim.ts` 的 `DEFAULTS`。改这里**热生效**：每次 hook 只 `stat` 一次 mtime，变了才重新解析，不必重启服务。

> **V2 那批 R4 键（`watermarkPct`／`targetPct`／`stepResults`／`keepResults`／`charsPerToken`／`modelWindows`）自计划 V2 Task 2 起是活判据**：`decide()` 先过水位闸门，越线才按量化档线一次裁一整档。下表写的「效果」就是今天的行为。
> ⚠ 唯一还没接线的是 **`dryRun`（Task 4）**：现在改它不改变行为。区间校验一直是真的：越界当场抛 ⇒ `cfg=` 落 `lastgood`。

| 键 | 默认值 | 正本写了 | 调高／改动的效果 |
|---|---|---|---|
| `enabled` | `true` | 否 | `false` ⇒ 整轮不动（三级开关①，热生效，日志 `skipped=disabled`） |
| `dryRun` | `false` | 是 | `true` ⇒ 照常判定、照常打那一行日志，但**一条都不写进请求**（先看后开火，灰度观察用）。⚠ 接线在计划 V2 Task 4，现在改它不改变行为；类型写错（非布尔）⇒ `parseConfig` 当场抛 |
| `dedup` | `true` | 是 | `false` ⇒ 关掉 R2，同一入参的重复读取不再互相取代（省得少，但一份原文都不舍得丢时用它） |
| `minRequestChars` | `24000` | 是 | 调低 ⇒ 短会话也开始裁（收益为负、且白白作废一次前缀缓存）；调高 ⇒ 只在大会话生效 |
| `minCharsToTrim` | `800` | 是 | 调低 ⇒ 小输出也被换成说明句（省不了几个 token）；调高 ⇒ 只动大块输出 |
| `watermarkPct` | `0.8` | 是 | R4 水位：估算占比 ρ＝请求序列化字符数 ÷ `windowCharsOf()`；ρ < 它 ⇒ 本轮一条都不裁、`skipped=-` 且 `cut=0`（「低于水位完全不介入」＝规格 §9.1 第 8 条；R2 也在闸门之后，见上表 `dedup` 行）。区间 `(0,1]`：`0`／`1.5` 这类越界 `parseConfig` 当场抛 ⇒ 整份配置走 `lastgood`，**不静默钳制** |
| `targetPct` | `0.6` | 是 | R4 目标线：越过水位才出手，一次裁到 ρ ≤ 它；**k_max 也压不回目标线就取 k_max**（能省多少省多少，`cut=k_max` 那格由夹具「压不回目标线 ⇒ 取 k_max」钉）。区间同上 `(0,1]`；它应当**低于** `watermarkPct`，两线之间的余量是给 `charsPerToken` 那个粗估系数的——但**两者的大小关系没有机器校验**（区间校验各管各的键），配反了就是「越线后一次裁到底」 |
| `stepResults` | `8` | 是 | 量化步长（单位＝`completed` 工具结果条数）：出手即一整档、档线＝k×它，两次出手之间前缀逐字节不变——这条才是「不再每轮作废缓存」的落点。锚点＝Anthropic 官方示例一次清 8 个 tool use（规格 §四 外部对照表）。夹具「出手即整档：省略条数＝cut×stepResults」钉的就是这一格。`0` 会让档线永远不动 ⇒ 抛（下界 1，含 1） |
| `keepResults` | `20` | 是 | 保留窗：最近 20 条工具结果无论多大、无论是否同参重复都不动（规格 §五；来历＝1009 实测读完三份大文件本身要 12–18 个工具轮）。它不是独立判据，是档线公式 C ≤ N − keepResults 的推论——R1 与 R2 都自动吃它（窗内、档线以上都不动手）。对照格「保留窗对照：缩到 2 立刻大量出手」与「R2 吃保留窗」两条守着它真在算 |
| `charsPerToken` | `2.6` | 是 | 字符→token 估算系数，只服务 ρ 这种粗粒度判断；标定法见规格 §9.2（计划 Task 6 落）。`windowCharsOf()` 乘出来的窗口字符数就是水位与目标线的分母，Task 2 起 `decide()` 每轮都在读它 |
| `modelWindows` | 见正本 | 是 | 模型上下文窗口表：键＝`providerID/modelID`，与 `event.model.providerID` ＋ `/` ＋ `event.model.id` **逐字同源**（Task 2 的查表键）；值＝该号在**本机部署配置** `~/.config/opencode/opencode.json` 的 `providers` 段里写的 `limit.context`（单位 token）。⚠ **整体替换、不是追加**：正本一旦写这个键就得列全本机在用的号，漏一个那个号就查不到窗口 ⇒ 整轮不动（fail-closed，`skipped=nowindow`；键由 `modelKeyOf()` 从 `event.model` 推，推不出也是同一个词）；换机／改号模型要同批改。查不到窗口**不猜默认值**（规格 §Global：认不出就不动）。对象写错形状（数组／值非正数）⇒ 抛 |
| `protectTools` | `[]` | 是（空数组） | **追加**项，不是替换：基线名单在 `trim.ts` 的 `BASE_PROTECT_TOOLS`。多一个名字就多免裁一类工具 |
| `protectPathGlobs` | `[]` | 是（空数组） | **追加**项，基线在 `BASE_PROTECT_GLOBS`。写法 `目录/**`、`目录/`（两者同义）或裸文件名（任意层级同名）；`\` 与 `/`、大小写都先归一再比 |
| `disabledFor` | `["C:/path/to/PublishHub"]` | 是（写作 `C:\\path\\to\\PublishHub`） | 命中的项目目录整轮不动（`skipped=disabledFor`）。前缀比较大小写不敏感 |
| `rerunSafeTools` | `["read","grep","glob","webfetch","websearch"]` | 否 | 说明句二分的白名单：写在这里的工具被省后挂**含「需要时重新执行即可获取」**的那句 |
| `idempotentPrefixes` | `["git status","git log","git diff","git show","ls","cat","pwd","rg","find"]` | 否 | 同上，作用于 bash 类工具（本机真名 `shell`）。前缀必须**成词**；命令里只要出现串联/重定向/命令替换或破坏性参数（`-delete`/`-exec`/`-ok`/`-rf`/`--force`）就一律不给「可重跑」那句 |
| `note.rerun` / `note.plain` | 见正本 | 是（与默认同文） | `{tool}` 是占位符。**模板里含 `<`、`>`、`@`、或为空/纯空白的键值会被忽略并保留默认句**（不抛错——抛会让 `parseConfig` 整份失败，接线层据此沿用上一次读到的好配置、只有首次就读不到才用 `DEFAULTS`，比忽略这一个键糟得多）。**「渲染后 ≤80 字」按三个主体分开管**：出货正本那两句＝`check-compat.mjs` 的形态守卫钉（断言正本 `note.*` 渲染后 ≤80）；`DEFAULTS` 两句＝夹具测钉（`test-context-trim.mjs` 里那组长度断言，**条数现算、别抄**）；**运行时改的自定义句只过「非空、无标记」这一层**，长度不进判据 |

> ⚠ **本机默认模型不在窗口表里 ⇒ 它的会话整轮 `skipped=nowindow` 空转**（1009 现查，是设计选择不是 bug）：部署配置 `~/.config/opencode/opencode.json` 顶层 `model` ＝ `opencode/mimo-v2.6-flash-free`，那个号在本机**读不到** `limit.context`（providers 段没给它配），所以按「拿不到分母就 fail-closed」没有列进 `modelWindows`。 ⇒ 默认号上裁剪根本不发生；真机验收（规格 §9.2）必须显式 `-m` 钉在表内的号（首选 `alibaba-token-plan-cn/qwen3.8-flash`），否则「四条判据全绿」也是假的。要在默认号上裁，先把窗口配进部署配置、再补进这张表，别在这儿猜一个数。

三条读数须知：

- **未知键是故意静默忽略的**（前向兼容：正本可能带本版本还不认识的键，判负会让插件起不来）。代价＝**键名打错不会报错，只会悄悄用默认值**。所以改完阈值要看日志里的数字有没有跟着变；`check-compat.mjs` 另有一条「正本键集合 vs `DEFAULTS` 键集合」的差集守卫（死旋钮当场报，`--selftest` 里带红例）。
- **写错类型／解析不了＝沿用上一次读到的好配置**（`index.ts` 的 `loadCfg()` 在解析失败时不重置 `cache.cfg`）：只有**首次**就读不到才落到 `trim.ts` 的 `DEFAULTS`；配置被删、被改成带尾逗号、被编辑器塞了 BOM，同样沿用上一次读到的那份。这条**不另打一行**：状态记在每次 hook 那一行日志的 `cfg=` 字段里（读过一次之后再失败＝`cfg=lastgood`，从来没读成过＝`cfg=default`），不会把会话搞挂。
- 正本必须**无 BOM、无尾逗号**：Windows 编辑器一保存就可能带上 BOM，那时 `parseConfig` 会静默失败——服务刚起来＝整份走 `DEFAULTS`，跑过一次之后＝沿用上一次读到的那份，两种都一样**不报错**：界面与日志一切正常、只有那行日志尾上的 `cfg=` 从 `ok` 变成 `lastgood`／`default`，而你改的那些数字不生效。冒烟测里有一条「首字符不是 U+FEFF」的断言守着这件事。

## 四、判据与硬要求

- **工具名是实测名，不是猜的**（1008 用形态探针在本机 opencode CLI 2.0.24 实测到的 22 个工具名）：基线保护名单 `BASE_PROTECT_TOOLS` ＝ `write`、`edit`、`question`、`skill`、`subagent`；可重跑白名单 `DEFAULTS.rerunSafeTools` ＝ `read`、`grep`、`glob`、`webfetch`、`websearch`。这台机上**没有** `bash`、`task`、`todo`/`todowrite`、`apply_patch`、`list` 这些名字（真正的 shell 工具叫 `shell`；代码里的 `BASHISH` 同时接受 `bash`/`shell`/`exec` 只是换宿主的容错）。换宿主版本时按**新的实测**改这两个常量，别猜。
- **保护名单要查两个名字**：`tool-result` 部件自带的名字与配对 `tool-call` 的名字，任一命中基线/追加名单就整条不动（实测两侧可能不一致）。
- **两条结构前置检查，任一不过就整轮不裁**（规格 §八）：① `messages` 非数组／少于 3 条／被宿主冻结；② 本轮要动的每一条 `tool-result` 都必须在**整个请求**里找得到配对的 `tool-call`（本机实测工具结果单独占一条 `role:"tool"` 消息、call 在前一条 assistant 里，所以配对表是按整请求建的）。半个配对被动过就是 provider 拒请求级别的事故。
- **说明句只按「重新执行是否安全」二选一**，且不含标识符、不含尖括号、不指向任何可取回对象；工具名消毒在 `renderNote()`（名字形如 id/检索柄就整词换成「工具」，只删字符会留下拼凑过的假名字）。
- **日志行是真机验收的判据，格式是合同**（每次 hook 调用**恰好一行**，异常与配置状态都折在同一行里）：

  ```
  [context-trim] session=<id> pruned=<n> saved_chars=<m> turns=<t> skipped=<reason|-> model=<providerID/modelID> cfg=<ok|lastgood|default>
  ```

  - `pruned` ＝ `apply()` 的返回值，也就是**虚拟落笔被拒之后真实写成的条数**，不是 `decide()` 给的 `edits.length`。拒两种：形状不符（`apply()` 自己复核 `result:{type:"text",value:字符串}`）、以及**嵌套部件被冻结**（那一条整条不落笔、也不计数，同场其余照常落笔——绝不让请求带着「按决定的一半」发出去）。`saved_chars` 才是判定层的节省量估计，两者不等就说明有编辑没落成（该当场怀疑形态，别放过）。
  - `skipped` 取值：`-`（正常动过或本来就没候选）、`disabled`、`disabledFor`、`nolocation`（`ctx.location.directory` 缺失／非字符串 ⇒ 认不出目录就不动，方向永远是「不认识就不裁」；它排在 `disabled` 之前判，所以目录认不出时日志给的是 `nolocation` 而不是 `disabled`，两者都不裁）、`shape`、`frozen`、`unserializable`、`request-under-threshold`、`nowindow`（`modelKeyOf()` 推不出模型键、或推出的键不在配置表 modelWindows 里 ⇒ 整轮不动＝fail-closed，方向与 `nolocation` 一致；`request-under-threshold` 排在它之前，短会话查不到窗口时报的还是前者）、`pairing`、`error:<异常首行，至多 160 字符>`。
  - `cfg` 取值：`ok`＝这一轮读到了配置（mtime 变了才重读，没变就沿用已经读到的那份）、`lastgood`＝读或解析失败、沿用上一次读到的好配置、`default`＝从来没读成过、用的是 `DEFAULTS`。1008 复评审抓到的坑（N1）＝配置读失败时那句诊断走的是**另一行** `console.error`，于是配置坏掉之后的**第一次 hook 调用打出两行**，而 Task 7 的生效判据只认一行 ⇒ 配置状态现在只有 `cfg=` 这一个出口。
  - 这行的**七个字段名与顺序**由离线断言钉住（§六 的日志契约那条）：格式一漂，Task 7 的 `pruned=<n>` 判据当场瞎，所以这里不许「顺手改一下措辞」。⚠ **词表的覆盖是分两层的**：经 `index.ts` 端到端走到的只有 `disabledFor`／`nolocation`／`nowindow`／`error:` 四个（1009 Task 2 补最后一格：`event.model` 缺失 ⇒ 恰好一行、`skipped=nowindow`、`pruned=0`；`cfg=` 的三个值也都端到端走过）；其余（`shape`／`frozen`／`pairing`／`request-under-threshold`／`unserializable`）是 `decide()` 层直接断言的，不是接线层产出的。**词表与代码产出值的差集对账＝同目录 `check-compat.mjs` 的词表守卫**（1008 落地：README↔代码**双向**差集，提取失效本身也判红，漂了即报；`selfcheck`「1v」每次都跑），长期守手。
  - ⚠ 本机上插件的 `console.*` **整块被宿主吞掉**：1008 实测不进 `opencode.log`；1009 在 2.0.25 上把 `opencode run --standalone --print-logs --log-level all` 的 stdout/stderr 也查了，同样一个字都没有。⇒ 这行只经「落文件」可见：真机验收用**同码仪表副本**（`trim.ts`／配置与出货逐字节相同，仅副本 `index.ts` 多一处 `appendFileSync`）收行，收完即删、配置还原。真机排查别去 `opencode.log` 找插件输出。

## 五、回滚

- **注释掉 `opencode.json` 里那一行插件路径** ⇒ 彻底不加载，回到今天状态，**零残骸**：无持久化状态、无库外文件、不动宿主任何东西，也不需要在配置里补别的东西。
- ⚠ 现状（1009）：正本里那行已按此注释＝未接线；判负原因与复测条件见 §六。
- ⚠ 现状（1017）：公司机卸了 OpenCode，OpenChamber 带的是单体 `opencode.exe`（实测 v2.0.29），全盘已无 `@opencode-ai` 类型包；本插件**不接 OpenChamber**（用户 1017 定）⇒ 守卫的宿主面在这台机上**没有输入**属设计状态、不是待办，所以 selfcheck 把它从红挪到黄。黄＝没跑，**不许读成「已过」**；恢复读数的条件＝宿主 `config\node_modules` 里真装回 `@opencode-ai/plugin`。材料侧四条静态守卫、夹具测与守卫自测不依赖宿主，照旧判红。
- 想只关不删：`enabled:false`（热生效，全局关）；想只豁免某台机／某项目：把它的路径前缀加进 `disabledFor`。三级开关＝`enabled` / 注释那一行 / `disabledFor`。
- 被裁的原文一直在落盘历史里（本插件只改发出的请求），回滚后重新请求就能看到完整原文，不需要任何恢复动作。

## 六、实测记录

- **离线（本任务已跑）**：`runtime\node\node.exe publish-pipeline\plugins\context-trim\test-context-trim.mjs` ⇒ 末行 `PASS=<n> FAIL=0`、退出码 0 才算过（**条数现算，别抄本文件里的数字**）。它把插件当纯函数跑一遍：混合夹具、零标记扫描、单调性／前缀逐字节稳定、说明句二分、两道门槛、能红探针，外加假 ctx 冒烟测与日志契约——注册钩子、真裁到、缺 `ctx.session` 不抛、**钩子注册自己 reject 也不抛**、`disabledFor` 逐字节不动、**目录认不出就不裁**（端到端：恰好一行、`skipped=nolocation`、`pruned=0`、10 轮超龄夹具逐字节不动——§四 那句「端到端走到」从此有 hook 级证据，不再只有 `shouldRunFor()` 断言）、冻结那条不落笔、配置正本无 BOM 且收得下、**改临时副本里的阈值与说明句后写进请求的值跟着变**（坐实「读的是文件」——副本读它自己那份 `context-trim.jsonc`，tracked 正本全程只读、跑完断言逐字节未变）、配置状态那三个值各自成立：读到了给 `cfg=ok`，把**副本**的配置改成解析不了的字节后**仍然只有一行**且 `cfg=lastgood`（裁剪条数沿用上一次读到的那份配置），压根不放配置文件时 `cfg=default`（行为退回 `DEFAULTS`）。副本目录＝`临时文件/_ctprobe-<pid>-<时间戳>-<tag>/`，跑完当场删掉并有断言盯着；**测试不写任何 tracked 文件**。⚠ 删不净时套件**会红**：Windows 文件占用（`EBUSY`）下 `rm` 静默失败、`existsSync===false` 断言当场判负——这是**有意的诚实红**（宁可见红的残留目录，也不要静默攒一堆 `_ctprobe-*`），下一个人别顺手把它改成宽容。
  - ⚠ 这条命令的 **stderr 固定会出现一行 `[MODULE_TYPELESS_PACKAGE_JSON] Warning: Module type of …/trim.ts is not specified and it doesn't parse as CommonJS`**。出处＝`publish-pipeline/package.json` 没有 `"type"` 字段（Node 只能把 `.ts` 按「没说清类型」再扫一遍），**与本插件无关**：判定只看退出码与末行 `FAIL=0`。两条**别做**的事——① 不要给 `publish-pipeline/package.json` 加 `"type":"module"`：那会把该目录下全部 CJS 脚本（发布管线本体、auth-manager 等）一起改判 ESM，为一行噪音动整条发布管线；② 不要往本插件目录塞 `package.json`：它对 opencode 自己的加载器有什么影响**未实测**，要动先去真机轮（计划 Task 7）拿证据。副本探针还多带**一行同类的** `MODULE_TYPELESS_PACKAGE_JSON`（按 package 作用域各报一次，本机实测第二个作用域＝工作空间根）——同一行噪音、同样别去修。
  - 同一份 stderr 里另有插件**装载期**的一行诊断（`宿主没有 ctx.session.hook，本插件不动作`）：它发生在 `setup()` 的注册阶段、不在任何一次 hook 调用里，每 `setup` 实例至多一次，**不属于**上面那份「每次 hook 调用恰好一行」的合同。hook 调用路径只打 `console.log`；配置读失败**不再有独立诊断行**（1008 复评审 N1），状态折在同一行的 `cfg=` 字段里。
- 仓内门禁同为收尾判据：`publish-pipeline/scripts/check_hardcoded_root.js`（本目录不许出现真实工作空间根字面量）、`check_doc_refs.js`（本 README 自 1008 起在 `MODULE_DOC_DIRS` 扫描面内，写悬空引用当场红）、`check_rule_integrity.js`；`runtime/selfcheck.js`「1v」每次自检跑本目录夹具测、形态守卫与守卫自测（1017 起判据＝守卫吐出的 FAIL 行内容：只吐「宿主类型缺失」记黄、其余 FAIL 记红、判据行读不到记红；**不再只看退出码**——无宿主的机器上退 2 里混得进真漂移）。形态守卫单独跑：`runtime\node\node.exe publish-pipeline\plugins\context-trim\check-compat.mjs`（0＝全过／1＝漂移／2＝本机找不到宿主 v2 类型＝**这次什么都没验，别当绿**）；加 `--selftest` 逐例证明**能红**：自带红例覆盖的全是**材料侧**四条静态守卫（README 锚句／正本配置／`index.ts`／`trim.ts`），宿主侧三条（宿主 `Plugin` 含 `id`／含 `setup`／找得到 `Plugin` 接口）按机器读库外 d.ts、自带红例够不到——红证是一次性人工测量（1008 评审轮在副本里改 `CANDIDATES` 逼红，记在 `临时文件/sdd-context-trim/task-6-review.md` 的 H1/H2/H5）；没有宿主机型的机器上退 2 并明说这次什么都没验。红例只喂 `临时文件/_ctcompat-selftest-*/` 临时副本，tracked 文件全程只读，删不净＝判负（与夹具测同规的诚实红）。
- **真机五步（1009 实测，本机 opencode 2.0.25；宿主形态见 1008 第 0 步：事件键 `agent/messages/model/options/sessionID/system/tools`，成功结果＝`tool-result` + `result:{type:"text", value:字符串}`）——结论＝Step 5 判负、现不接线**：
  - **Step 1 加载 ✅**：条目下发后 `opencode plugin list` 出现 `context-trim`；当日 `failed to load plugin` 全是 goal 插件的，本插件零条。
  - **Step 2 生效 ✅**：验收会话 `pruned` 1→14、`saved_chars` 到 369,190、`skipped=-`、`cfg=ok`。观测通道＝§四 末条 ⚠ 说的同码仪表副本（日志被宿主吞）。
  - **Step 3 洁净 ✅**：库 `session_message` 全表扫——工具结果里说明句 0 处、标记 0 处，工具输出逐字节原样（三份 read 输出 29,159／14,531／24,698 全在）。唯一形态：模型**自己**在推理文字里引用说明句会被正常落盘（3 行，模型生成物，不是我方写入）。
  - **Step 4 反向对照 ✅**：`enabled:false` ⇒ `skipped=disabled pruned=0`；`staleTurns:0` ⇒ `pruned=21 saved_chars=174895`；还原发货配置 ⇒ `pruned=15 saved_chars=121819`。两级开关与阈值都不是恒真摆设。**（1009 就地标注：`staleTurns` 这个键与它的轮次口径已随计划 V2 Task 2 删除，本行是当时那批实测的记录，不是现行旋钮——现行反向对照改成 `stepResults`／`keepResults`，见规格 §9.2 第 4 步。）**
  - **Step 5 开/关对照 ❌**（同一 prompt 脚本各跑一遍；口径＝`session_message.data.tokens` 的 `input + cache.read`）：OFF **3,501,575**（input 162,760）vs ON **3,305,849**（input **1,720,005**）——总量 −5.6%，但 **fresh input ×10.6、cache.read −52.5%、缓存占提示量 95.4%→48.0%**；ON 侧还多 8 轮工具往返（33 vs 25 条 assistant 行）、reasoning ×5.1、墙钟 ×3.6。逐请求看：**凡有裁剪发生的请求，fresh≈整段上下文**（改老消息＝作废该点之后的前缀缓存，规格 §十一 的预言实测坐实）。⇒ 按 §十一 的验收本义（省 token 且不破缓存）判**负**、不接线。**（1009 晚间计划 V2 已把上面两条修法的代码落地：R4 水位＋量化档线取代轮次年龄、`staleTurns` 删除、`groupKeyOf` 仍待 Task 3 加回段号；判负结论**维持不变**——复测＝规格 §9.2 第 5 步还没跑，接线仍要等计划 Task 7。）**
  - **根因＝两处规则缺陷（修法候选）**：①R2 对 `read` 的分组键丢段号（`groupKeyOf`）——大文件分块续读时「新块挤掉旧块」，模型判「没读全」再重读；②R1 的「龄」＝工具轮数——多段工序 8 轮内把仍在用的输出判冷。修法：**1009 午后已出设计改稿（待用户复核，代码未动）**＝R2 恢复**同参去重**（offset/limit 进键）＋ 新增 **R4「水位＋量化档线」**（按模型上下文窗口相对：ρ < `watermarkPct` 0.80 完全不裁；越线才出手，一次按 `stepResults` 条量化、压回 `targetPct` 0.60，两次出手之间请求前缀逐字节不变；查不到窗口 ⇒ `skipped=nowindow` 不动）＋ 保留窗 `keepResults`；~~R1 龄改数 user 消息~~ 这条候选作废（06:00 那种「一句话跑几小时」的会话只有一条 user 消息，按 user 回合算龄＝永远不裁）。现行判据、默认值来历与四条复测判据见规格 §四／§9.2 第 5 步。全量账本与证据件在 `临时文件/sdd-context-trim/`（瘦身只清 >7 天前的东西；结论以本文件与本轮提交为准）。
