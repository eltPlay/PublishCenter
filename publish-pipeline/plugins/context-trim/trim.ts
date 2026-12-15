// context-trim 判定内核：纯函数、零 import（连 node 内置都不要）——
// 同一份代码要能被 Node（离线夹具测）与 OpenCode 的 Bun 加载器（运行时）直接吃。
// 规格正本：产物库/文档/opencode上下文裁剪插件-设计-20260929.md

export interface NoteCfg { rerun: string; plain: string }

export interface Config {
  enabled: boolean
  // 先看后开火：true ⇒ 判定与那一行日志照跑、一条都不写进请求（接线在计划 Task 4）。
  dryRun: boolean
  minRequestChars: number
  minCharsToTrim: number
  // R4 水位：ρ＝本轮请求序列化字符数 ÷ `windowCharsOf()` 的窗口；ρ < `watermarkPct` ⇒ 本轮一条都不裁（decide() 的水位闸门，计划 V2 Task 2 起是活判据）。
  watermarkPct: number
  // R4 目标线：越过水位才出手，一次裁到 ρ ≤ `targetPct`（两线之间留 20% 余量，估算粗一点也不改结论）。
  targetPct: number
  // 量化步长，单位＝`completed` 工具结果条数：出手即一整档（档线＝k × stepResults）。
  stepResults: number
  // 保留窗：最近 `keepResults` 条一律不动。它不是独立一条判据，而是档线公式 C ≤ N − keepResults 的推论（规格 §五）。
  keepResults: number
  // 字符→token 估算系数，只服务水位这种粗粒度判断；标定法见规格 §9.2。
  charsPerToken: number
  // 模型上下文窗口（单位＝token）。⚠ 键＝`providerID/modelID`，与 event.model.providerID + "/" + event.model.id 逐字同源。
  // ⚠ parseConfig 对它做**整体替换**（不是追加）：正本写了这个键就得列全本机在用的号，漏一个那个号就静默落 nowindow。
  modelWindows: Record<string, number>
  dedup: boolean
  protectTools: string[]
  protectPathGlobs: string[]
  disabledFor: string[]
  rerunSafeTools: string[]
  idempotentPrefixes: string[]
  note: NoteCfg
}

// 规格 §五 的基线保护项（配置里的 protectTools / protectPathGlobs 是追加、不是替换；多一个名字就多免裁一类工具）。
// 名单逐字取自规格 §9.2 第 0 步在本机 CLI 2.0.24 实测到的工具分布：子代理结果的真名是 `subagent`，
// 写类只有 `write`/`edit` ⇒ 换宿主版本时按新的实测改这里，不猜。
export const BASE_PROTECT_TOOLS: string[] = [
  "write", "edit", "question", "skill", "subagent",
]
export const BASE_PROTECT_GLOBS: string[] = [
  "知识库/**", "规范/**", "产物库/文档/**", "AGENTS.md", "publish-pipeline/**",
]

export const DEFAULTS: Config = {
  enabled: true,
  dryRun: false,
  minRequestChars: 24000,
  minCharsToTrim: 800,
  watermarkPct: 0.8,
  targetPct: 0.6,
  stepResults: 8,        // 锚点：Anthropic 官方示例一次清 8 个 tool use（规格 §四 外部对照表）
  keepResults: 20,       // 1009 实测：读完三份大文件本身用 12–18 个工具轮
  charsPerToken: 2.6,    // 粗粒度估算，规格 §9.2 标定（计划 Task 6）
  // 键必须与 event.model.providerID + "/" + event.model.id 逐字同源；
  // 值＝本机部署配置里该号的 limit.context（1009 现查 ~/.config/opencode/opencode.json 的 providers 段）。
  // ⚠ 换机／改号模型要同批改。qwen3.8-flash 的 256000 是**人为压过的**（真实上限 100 万，压到 256K 让宿主 auto 压缩早触发、
  //   把每步体积封顶在百炼 TPM 之内），别拿 models.dev 的标称值替换它。
  modelWindows: {
    "alibaba-token-plan-cn/qwen3.8-flash": 256000,
    "alibaba-token-plan-cn/glm-5.3": 400000,
    "alibaba-token-plan-cn/deepseek-v4.1-flash": 400000,
  },
  dedup: true,
  protectTools: [],
  protectPathGlobs: [],
  disabledFor: ["D:/PublishHub"],
  // 同一份实测：规格 §四 那张名单里的 `list` 在这台机的 22 个工具名里不存在，留着只是个空名。
  rerunSafeTools: ["read", "grep", "glob", "webfetch", "websearch"],
  idempotentPrefixes: ["git status", "git log", "git diff", "git show", "ls", "cat", "pwd", "rg", "find"],
  // 1009 删掉了旧 rerun／plain 里那句「与后续结论无关」的断言（规格 §四 说明句表／§9.1 第 11 条）：
  // 插件没有任何判据知道这件事，它是**断言**不是提示；真机上模型恰恰抓住这句去反推「哪些内容被判为无关」，白烧推理。
  note: {
    rerun: "（较早的 {tool} 输出已在发送前省略，需要时重新执行即可获取。）",
    plain: "（较早的 {tool} 输出已在发送前省略。）",
  },
}

// JSONC：剥 // 与 /* */ 注释。逐字符扫，字符串内部不动（不引 jsonc 库，规格 §七）。
export function stripComments(src: string): string {
  let out = ""
  let i = 0
  let q = ""
  while (i < src.length) {
    const c = src[i]
    if (q) {
      out += c
      if (c === "\\" && i + 1 < src.length) { out += src[i + 1]; i += 2; continue }
      if (c === q) q = ""
      i++
      continue
    }
    if (c === '"' || c === "'") { q = c; out += c; i++; continue }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue }
    if (c === "/" && src[i + 1] === "*") {
      i += 2
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++
      i += 2
      continue
    }
    out += c
    i++
  }
  return out
}

// 规格 §二.1 的三个标记字符。判定只写这一处：配置侧（parseConfig 收 note 模板）与渲染侧（renderNote 收工具名）
// 问的是同一个问题，两处各写一遍字面量的话，改一侧漏一侧就是「门禁放过、运行时漏」。
const NOTE_MARKERS = /[@<>]/

// R4 那两个比例键与量化步长的区间（越界一律**抛**：抛＝loadCfg 走 lastgood、日志 cfg= 看得见；
// 静默钳制＝把运营配错的那个数字当成在用的那个，正撞 README §三 那条「不报错的失败」）。
const RATIO_KEYS = ["watermarkPct", "targetPct"]
const FLOOR_ONE_KEYS = ["stepResults"]

export function parseConfig(text: string): Config {
  const raw = JSON.parse(stripComments(text))
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("context-trim 配置必须是对象")
  const cfg: Config = JSON.parse(JSON.stringify(DEFAULTS))
  for (const k of Object.keys(cfg)) {
    if (!(k in raw)) continue
    const v = raw[k]
    const cur = (cfg as any)[k]
    if (k === "note") {
      if (!v || typeof v !== "object") throw new Error("note 必须是对象")
      // 说明句是**直进模型上下文**的文字，renderNote 只消毒 {tool}、管不到模板本身，所以标记必须在进配置对象之前就被拒（规格 §二.1）。
      // 空串／纯空白与标记同规回落默认句：说明句是唯一允许注入模型的语言，空值会把任何 ≥1 字符的旧输出换成空白——
      // 模型可见文本既无内容也无解释，而 decide 的「不省就不动」只挡更长的值、挡不住这个方向（终评 Minor-2）。
      // 处置＝忽略那一个键、保留默认句，**不抛错**：抛会让 parseConfig 整份失败，调用方（index.ts 的 loadCfg）据此沿用上一次读到的好配置、首次就读不到才用 DEFAULTS——比只忽略这一个键糟得多。
      if (typeof v.rerun === "string" && v.rerun.trim().length > 0 && !NOTE_MARKERS.test(v.rerun)) cfg.note.rerun = v.rerun
      if (typeof v.plain === "string" && v.plain.trim().length > 0 && !NOTE_MARKERS.test(v.plain)) cfg.note.plain = v.plain
      continue
    }
    // 对象型的 modelWindows 必须在这里显式收：下面三个分支只认 boolean/number/数组，
    // 不写这一支就是**又一个死旋钮**（正本写了、运行时静默忽略，且没有任何守卫报红）。
    // 处置与比例键同方向＝**抛**，让整份配置走 lastgood，而不是收下这份错的窗口表。
    if (k === "modelWindows") {
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("modelWindows 必须是 {模型键: 正数} 对象")
      const clean: Record<string, number> = {}
      for (const mk of Object.keys(v)) {
        const mv = (v as any)[mk]
        if (typeof mv !== "number" || !isFinite(mv) || mv <= 0) throw new Error("modelWindows." + mk + " 必须是 >0 的数字")
        clean[mk] = mv
      }
      // 整体替换、不是追加（`protectTools` 那种「基线在代码里、配置只追加」的结构在这里没有基线可追加：
      // 窗口是机器事实，拿 DEFAULTS 的号去并副本机的号只会凭空造出一个查不到的窗口）。
      cfg.modelWindows = clean
      continue
    }
    if (typeof cur === "boolean") {
      if (typeof v !== "boolean") throw new Error(k + " 必须是布尔")
      ;(cfg as any)[k] = v
      continue
    }
    if (typeof cur === "number") {
      if (typeof v !== "number" || !isFinite(v) || v < 0) throw new Error(k + " 必须是 >=0 的数字")
      if (RATIO_KEYS.indexOf(k) >= 0 && !(v > 0 && v <= 1)) throw new Error(k + " 必须在 (0,1]")
      if (FLOOR_ONE_KEYS.indexOf(k) >= 0 && !(v >= 1)) throw new Error(k + " 必须 >=1")
      ;(cfg as any)[k] = v
      continue
    }
    if (Array.isArray(cur)) {
      if (!Array.isArray(v) || v.some((x: any) => typeof x !== "string")) throw new Error(k + " 必须是字符串数组")
      ;(cfg as any)[k] = v.slice()
      continue
    }
  }
  return cfg
}

// 查窗口表用的键：provider 取 providerID，id 依次取 id／modelID／name（与 index.ts 的 modelTag() 同风格的读侧宽容）。
// 认不出＝空串 ⇒ windowCharsOf 给 0 ⇒ 整轮 nowindow（fail-closed，方向与 nolocation 一致）。
// 放 trim.ts 而不是 index.ts：纯函数才能离线断言（裁定 R3），Task 4 打日志那一行也要用它。
export function modelKeyOf(model: any): string {
  if (!model || typeof model !== "object") return ""
  const p = typeof model.providerID === "string" ? model.providerID : ""
  const raw = model.id || model.modelID || model.name || ""
  const id = typeof raw === "string" ? raw : ""
  if (!p || !id) return ""
  return p + "/" + id
}

// 该模型的窗口换成字符数。0 ＝ 认不出这个模型 ⇒ 调用方落 nowindow（fail-closed，与 nolocation 同方向：
// 「不知道窗口多大」不等于「窗口很大可以放心裁」，反过来猜一个默认值就等于对着一台不知道规模的机器动手）。
// decide() 的 R4 用它算 ρ＝请求序列化字符数 ÷ 本函数返回值；charsPerToken 缺失／非正数时回落到 2.6（同一个粗粒度系数，
// 只为「算不出 ρ 就整轮不动」让路，不拿 0 去除）。
export function windowCharsOf(cfg: Config, modelKey: string): number {
  const w = cfg.modelWindows ? (cfg.modelWindows as any)[modelKey] : undefined
  if (typeof w !== "number" || !(w > 0)) return 0
  const r = cfg.charsPerToken > 0 ? cfg.charsPerToken : 2.6
  return w * r
}

// disabledFor 走 normalizePath（连大小写一起归一），与 glob 那一侧带 i 的判据同口径——
// 同一个「是不是同一前缀」问出两个答案，副本目录就会静默不被排除。
export function shouldRunFor(dir: string, cfg: Config): { run: boolean; reason: string } {
  // 认不出目录（ctx.location 缺失／形状变了）就**不动作**：这道闸唯一的职责是豁免（§七 三级开关③），
  // 方向必须是「不知道在哪就不裁」——反过来就等于宿主形状一变，正好把该被保护的那台机静默裁掉（§二 硬要求 3）。
  // 判空必须做在归一化**之后**：`"   "`／`"\t\n"`／`"/"` 归一化后都是空串，原先只查 `dir === ""` 会把它们放行到
  // run:true（终评 Minor-1 的 fail-open）。非字符串不进归一化、直接落同一格；nolocation 仍先于 disabled 判。
  const d = typeof dir === "string" ? normalizePath(dir) : ""
  if (!d) return { run: false, reason: "nolocation" }
  if (!cfg || cfg.enabled !== true) return { run: false, reason: "disabled" }
  for (const item of cfg.disabledFor) {
    const p = normalizePath(item)
    if (!p) continue
    if (d === p || d.startsWith(p + "/")) return { run: false, reason: "disabledFor" }
  }
  return { run: true, reason: "" }
}

// 折叠规则的正本：反斜杠→正斜杠、折叠重复分隔符、整条小写；**尾斜杠留着不去**，去不去由调用方决定。
// 小写的是整条路径而不止盘符：Windows 路径大小写不敏感，而 glob 命中的正则一律带 i，
// 只折盘符会留下 `D:/X` 与 `d:/x` 两种写法并存，比较处漏一次 toLowerCase 就是**静默不保护**。
// 规格 §五：fork 的 matchesGlob 只折叠双反斜杠，Windows 单反斜杠绝对路径能否命中从未实测 ⇒ 我们自己归一。
// UNC 的 `//server/share` 会被折叠成 `/server/share`（本仓路径都在盘符下，按此口径先不特判）。
function normalizeFolds(p: string): string {
  let s = String(p || "").trim().replace(/\\/g, "/")
  return s.replace(/\/{2,}/g, "/").toLowerCase()
}

// 路径归一＝折叠 + 去尾斜杠。尾斜杠单独留给 globToRegex 判意图（`目录/` 与 `目录/**` 同义），
// 所以折叠规则只有上面一份正本——在 globToRegex 里再手写一遍折叠，两处就会各漂各的。
export function normalizePath(p: string): string {
  return normalizeFolds(p).replace(/\/+$/, "")
}

// 单个路径段转正则：`*` 不跨段、`?` 一个字符，其余正则元字符按字面。
function globPart(p: string): string {
  let out = ""
  for (const c of p) {
    if (c === "*") out += "[^/]*"
    else if (c === "?") out += "[^/]"
    else out += /[.+^$(){}[\]|\\]/.test(c) ? "\\" + c : c
  }
  return out
}

// 支持三类写法：`目录/**`（含该目录一切）、`目录/`（同义）、裸文件名或普通 glob（任意层级同名）。
// 两头都按**整段**锚（前缀 `(^|/)`、结尾 `$`），否则 `AGENTS.md` 会连 `我的AGENTS.md` 一起判成受保护。
// 目录式判据必须在**留着尾斜杠**的串上做（normalizeFolds，不是 normalizePath）：尾斜杠一去，`目录/` 就只剩
// 「匹配那条路径本身叫 目录」⇒ 分支永不触发、整目录静默不保护，而 `目录/` 恰是运营改配置最顺手的一种写法。
export function globToRegex(g: string): RegExp {
  const s = normalizeFolds(g)
  const dir = s.endsWith("/**") ? s.slice(0, -3) : s.endsWith("/") ? s.slice(0, -1) : ""
  if (dir) return new RegExp("(^|/)" + dir.split("/").map(globPart).join("/") + "(/.*)?$", "i")
  if (!s) return /(?!)/
  return new RegExp("(^|/)" + s.split("/").map(globPart).join("/") + "$", "i")
}

export function compileGlobs(list: string[]): RegExp[] {
  return (list || []).map((x) => globToRegex(x))
}

export function isProtectedPath(p: string, globs: RegExp[]): boolean {
  const s = normalizePath(p)
  if (!s) return false
  for (const re of globs) if (re.test(s)) return true
  return false
}

// 调用参数里的路径字段（规格 §五 列的四类键名）。命中顺序＝数组顺序，别依赖对象枚举顺序。
// 只认这四个键名：`notebook_path_ignored` 这类近似键不配被当路径保护。
export function pathFields(input: any): string[] {
  const out: string[] = []
  if (!input || typeof input !== "object") return out
  for (const k of ["filePath", "file", "notebookPath", "path"]) {
    const v = (input as any)[k]
    if (typeof v === "string" && v) out.push(v)
  }
  return out
}

const BASHISH = ["bash", "shell", "exec"]

// 串联与控制符：`;`、`|`（含 `||`）、`&`（含 `&&`）、`<` `>`（重定向）、反引号与 `$(`（命令替换）、换行。
// 出现任一就整条判不可重跑——白名单前缀担保的是**这一条命令**，`git status && rm -rf x` 里它只盖住了前半段。
const SHELL_COMPOSITE = /[;|&<>`\n\r]|\$\(/

// 破坏性参数：白名单里有 `find`、`cat`，而前缀只担保「这条命令的意图」、担保不了它的参数——
// `find . -delete` 前缀成词、又无任何串联符，按前缀规则会被判可重跑，说明句于是对一条删文件的命令写「需要时重新执行即可获取」。
// 只收这五个词（规格 §四「没登记的命令一律按不可重跑」的同一意图：不递刀优先于提示齐全）。
// 前面要求行首或空白＝按**参数词**判，`--porcelain` 这类常规参数不因此被误伤（误伤只是少一句提示，但仍没必要）。
const DESTRUCTIVE_ARGS = /(?:^|\s)-(?:delete|exec|ok|rf)\b|(?:^|\s)--force\b/

// 「重新执行是否安全」——白名单口径：没登记的一律按不可重跑对待（规格 §四 说明句二分）。
// bash 类工具不能整族放行：`git push` 重跑＝二次对外生效，所以只看命令前缀白名单，认不出命令就判不可重跑。
// 前缀还须**成词**（整条相等，或其后紧跟空格）：光 startsWith 会让 `lsblob --force-delete` 算成 `ls`。
// 这两条收紧的都是同一件事——说明句里那句「需要时重新执行即可获取」是给模型的许可，
// 判错一次就是劝它重跑一条毁数据/已对外生效的命令，比少给一句提示严重得多（宁可漏给、不可错给）。
export function rerunSafe(tool: string, input: any, cfg: Config): boolean {
  const t = String(tool || "").toLowerCase()
  if ((cfg.rerunSafeTools || []).some((x) => String(x).toLowerCase() === t)) return true
  if (BASHISH.indexOf(t) >= 0) {
    const cmd = String((input && (input.command ?? input.cmd)) || "").trim().toLowerCase()
    if (!cmd || SHELL_COMPOSITE.test(cmd) || DESTRUCTIVE_ARGS.test(cmd)) return false
    return (cfg.idempotentPrefixes || []).some((p) => {
      const pre = String(p).toLowerCase().trim()
      return !!pre && (cmd === pre || cmd.startsWith(pre + " "))
    })
  }
  return false
}

// 说明句是要注入模型上下文的文字，工具名按字面写、不带尖括号（规格 §六 零标记）。
// 真实工具名是短 ASCII 词，所以判负条件不止 `@ < >`：含空白、超长、或带 id/检索柄样的尾巴（下划线后连续十六进制）
// 一律**整词换成「工具」**——只删字符会留下拼凑过的假名字，比整词替换更难判。
const TOOL_NAME_SHAPE = /^[A-Za-z][A-Za-z0-9_.:-]{0,31}$/
const ID_LIKE_TAIL = /(?:_|^)[0-9a-f]{8,}/i

export function renderNote(tpl: string, tool: string): string {
  const name = String(tool || "")
  const safe = !!name && !NOTE_MARKERS.test(name) && TOOL_NAME_SHAPE.test(name) && !ID_LIKE_TAIL.test(name)
  return String(tpl || "").split("{tool}").join(safe ? name : "工具")
}

export function noteFor(tool: string, input: any, cfg: Config): string {
  return renderNote(rerunSafe(tool, input, cfg) ? cfg.note.rerun : cfg.note.plain, tool)
}

export interface Edit { messageIndex: number; partIndex: number; value: string; rule: string; savedChars: number }
// cut＝本轮的档线序号 k（日志行的 cut= 读它，计划 V2 Task 4）。R4 之后「生效判据」不再是 pruned>0，
// 而是「跳档那一轮 pruned 跳一大批、其余轮恒定同一个值」——没有这个字段真机分不出「按设计静默」与「判据坏了」（规格 §七）。
export interface Decision { skip: string; edits: Edit[]; savedChars: number; turns: number; cut: number }

interface Cand {
  mi: number; pi: number; tool: string; callTool: string; callId: string; input: any
  text: string; status: "completed" | "error"; hasCall: boolean
  seq: number            // 在本轮**全部 completed 工具结果**里的位次（1 起）；非 completed 记 0
}

// ---- 形态适配器：读侧宽容、写侧严格（规格 §八「形态不认识就不动」）----
// 宿主 2.0.19 的真实键名要等真机探针才有结论，所以读的时候并列几种常见写法；
// 但**动手的判据只有 classify 一条**（字符串换字符串）——认不出就整条不动，绝不猜着改。
export function callIdOf(part: any): string {
  if (!part || typeof part !== "object") return ""
  const v = part.toolCallId ?? part.callId ?? part.tool_use_id ?? part.id
  return typeof v === "string" ? v : ""
}

export function isCallPart(part: any): boolean {
  const t = part && part.type
  return t === "tool-call" || t === "toolCall" || t === "tool_use"
}

function toolOf(part: any): string {
  const v = part && (part.toolName ?? part.name)
  return typeof v === "string" ? v : ""
}

// 唯一的写入口判据：completed 与 error **都**必须是 result={type:"text", value:字符串}。
// 为什么 error 也不读 part.error：规格 §三 把本插件的**唯一写动作**定为「替换 tool-result part 的 result.value」，
// 写侧只留这一个字段，"不可能改坏结构" 才是真的——两处各写一个字段＝apply 要认两套、认漏那套就静默丢编辑＋虚报节省量。
// 所以宿主若把错因只放在 part.error，那条就是「形态不认识」（§八）⇒ 整条不动（fail-open 是设计好的，不是 bug）。
// 本机 CLI 2.0.24 实测（§9.2 第 0 步）给出这条的现行口径：失败的调用**不是一种独立部件**——它照样是 type:"tool-result"，
// 只是 result＝{type:"content",value:非字符串} ⇒ 由下面那条「结构化输出返回 null」挡在写入口外，本插件不动它。
// 结构化输出／running／pending 都返回 null，规格 §五 把「状态非 completed／error」列进保护名单说的是同一件事。
export function classify(part: any): { status: "completed" | "error"; text: string } | null {
  if (!part || typeof part !== "object") return null
  const r = part.result
  if (!(r && r.type === "text" && typeof r.value === "string")) return null
  if (part.type === "tool-result") return { status: "completed", text: r.value }
  if (part.type === "tool-error") return { status: "error", text: r.value }
  return null
}

// 入参优先取**配对 call** 上的：部分宿主形态里 result 不带 input，而 R2 分组与路径保护两件事都只能从入参判。
function inputOf(part: any, callPart: any): any {
  if (callPart && callPart.input && typeof callPart.input === "object") return callPart.input
  if (part && part.input && typeof part.input === "object") return part.input
  if (part && part.arguments && typeof part.arguments === "object") return part.arguments
  return {}
}

// 键序无关的规范化 JSON：R2 要「同一入参 ⇒ 同一键串」，而对象键的枚举顺序没有保证。
function canonJson(v: any): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v)
  if (Array.isArray(v)) return "[" + v.map(canonJson).join(",") + "]"
  const keys = Object.keys(v).sort()
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonJson(v[k])).join(",") + "}"
}

// R2 的分组键（规格 §四）：read 只取归一后的 path、丢掉 offset/limit（同一文件后一次读取取代前一次，不论两次读的是哪一段）；
// bash 压掉空白差异取命令本身；其余按规范化入参。分隔符 \\u0001 不会出现在路径与命令里，免得两族键互撞。
// normalizePath 在这里只用于**比较**（它整条小写，拿它的输出去显示或访问文件系统都是错的）。
export function groupKeyOf(tool: string, input: any): string {
  const t = String(tool || "").toLowerCase()
  if (t === "read") {
    const p = pathFields(input)[0]
    if (p) return "read\u0001" + normalizePath(p)
  }
  if (BASHISH.indexOf(t) >= 0) {
    const cmd = String((input && (input.command ?? input.cmd)) || "").trim().replace(/\s+/g, " ")
    if (cmd) return t + "\u0001" + cmd
  }
  return t + "\u0001" + canonJson(input || {})
}

function roleOf(m: any): string {
  return String((m && (m.role ?? m.type)) || "")
}

// 判定内核：纯读，**一个字节都不改 messages**（写动作只有 apply 那一处，且只写 result.value）。
// 产出「改哪几条、改成什么」，落不落手由调用方定；skip 非空＝整轮不动，原因供日志行。
// 参数类型写 `any` 而不是 `any[]`：形态检查的第一件事就是「它到底是不是数组」，签名先承诺它是数组等于让编译器替我们撒谎，
// 而夹具（和真机上宿主哪天传来的东西）喂的正是 null 这类非数组。
//
// V2（计划 Task 2）：候选只看三件事——completed／不在 §五 名单／原文 ≥ minCharsToTrim；
// 「还在不在用、紧不紧张」整个交给 R4（水位闸门决定要不要动手、量化档线决定一次动几档）。
// **旧口径「年龄＝其后 assistant 条数」与 `staleTurns` 键（本批已删）一起作废**：本机一条 assistant 就是一个工具轮，
// 读完三个大文件本身要 12–18 轮 ⇒ 还在用的输出被判冷，这是 1009 重读回环的成因（规格 §四）。
// 档线的单位是**条数**（结构量）而不是字符量：字符量会被我们自己的省略改变，拿已裁的树回喂时档线就会漂；
// 而我们从不增删部件 ⇒ completed 的条数与是否省略过无关，回喂也算得同一条线（规格 §四 单调性、§9.1 第 3 条）。
export function decide(messages: any, cfg: Config, modelKey: string): Decision {
  const out: Decision = { skip: "", edits: [], savedChars: 0, turns: 0, cut: 0 }
  // 结构前置检查 ①（规格 §八）：形态不对／条数太少／宿主冻结了请求体 ⇒ 静默不动手，也不抛
  if (!Array.isArray(messages) || messages.length < 3) { out.skip = "shape"; return out }
  if (Object.isFrozen(messages)) { out.skip = "frozen"; return out }
  // R0' 整请求门槛（规格 §四）：短会话裁不了几个 token，却白白作废一次前缀缓存 ⇒ 连扫描都省
  // 序列化炸掉单独给一个原因词：它和「形态不对」是两回事（前者＝请求里混进了循环引用/toJSON 抛错这类内容），
  // 日志只有一行，两个根因挤在同一个 "shape" 里就等于没结论。
  let chars = 0
  try { chars = JSON.stringify(messages).length } catch { out.skip = "unserializable"; return out }
  if (chars < cfg.minRequestChars) { out.skip = "request-under-threshold"; return out }

  // R4 的分母：查不到这个模型的窗口 ⇒ 整轮不动（fail-closed，与 nolocation 同方向——
  // 「不知道窗口多大」不等于「窗口很大可以放心裁」，反过来猜一个默认值就是对着一台不知道规模的机器动手）。
  // 排在体积门槛之后、任何写判据之前：没有分母连「紧不紧张」都算不出来。
  const winChars = windowCharsOf(cfg, modelKey)
  if (!winChars) { out.skip = "nowindow"; return out }
  const step = cfg.stepResults >= 1 ? Math.floor(cfg.stepResults) : 1

  let seen = 0
  for (let i = 0; i < messages.length; i++) if (roleOf(messages[i]) === "assistant") seen++
  out.turns = seen                                    // 纯观测量（日志行的 turns=）：判定不再依赖年龄

  // 配对表：R2 取入参、以及结构前置检查 ②（每个要动的 result 都要找得到对应 call）都靠它
  const calls: Record<string, any> = {}
  for (const m of messages) {
    const content = m && m.content
    if (!Array.isArray(content)) continue
    for (const p of content) if (isCallPart(p)) { const id = callIdOf(p); if (id && !calls[id]) calls[id] = p }
  }

  const cands: Cand[] = []
  let nCompleted = 0
  for (let mi = 0; mi < messages.length; mi++) {
    const content = messages[mi] && messages[mi].content
    if (!Array.isArray(content)) continue
    for (let pi = 0; pi < content.length; pi++) {
      const part = content[pi]
      const cls = classify(part)
      if (!cls) continue
      const id = callIdOf(part)
      if (!id) { out.skip = "pairing"; return out }        // 连 call-id 都没有 ⇒ 整轮放弃（后面没法安全配对）
      const completed = cls.status === "completed"
      cands.push({
        // 工具名与入参同规矩：**result 自带优先，取不到就回退到配对的 call**——拿 "" 去比名单＝写类工具与所有子代理结果
        // 一起静默失保，read 的分组键也会退化成整入参。配对 call 的名字另存一份（`callTool`）：§五 保护的是**一类工具**，
        // 而实测 result 部件自带 `name`、call 另有其名，两侧不一致时不能只按合成出来的那一个名判。
        mi, pi, tool: toolOf(part) || toolOf(calls[id]), callTool: toolOf(calls[id]), callId: id, input: inputOf(part, calls[id]),
        text: cls.text, status: cls.status, hasCall: !!calls[id],
        // 序号＝它在本轮**全部** completed 结果里的位次（1 起）。非 completed 记 0：不进候选、也不占档线的号。
        seq: completed ? ++nCompleted : 0,
      })
    }
  }

  const protectTools = BASE_PROTECT_TOOLS.concat(cfg.protectTools || []).map((x) => String(x).toLowerCase())
  const globs = compileGlobs(BASE_PROTECT_GLOBS.concat(cfg.protectPathGlobs || []))

  // 候选集 E：只看上面那三件事（规格 §四 候选口径）。i＝它在 cands 里的下标，R2 的「组内最靠后」用它比。
  const elig: { c: Cand; note: string; save: number; i: number }[] = []
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i]
    // 规则只发给 completed：动 error 那种结果要改的是 `result.type` 这个判别字段（真机实测失败的调用也是 tool-result，
    // 只是 result＝{type:"content",value:非字符串}），而「字符串换字符串、不增删不改结构」（§三/§八）是我们敢在别人的
    // 会话里改请求的唯一理由 ⇒ 按结果类型猜「这条是报错」不在本插件的动作范围内，属做不了的事、不是待补的缺口。
    if (c.status !== "completed") continue
    // §五 保护的是**一类工具**，而实测 result 部件自带 `name`、配对的 call 另有其名 ⇒ 两个名字都查，任一命中就整条不动。
    if (protectTools.indexOf(String(c.tool).toLowerCase()) >= 0 || protectTools.indexOf(String(c.callTool).toLowerCase()) >= 0) continue
    if (pathFields(c.input).some((p) => isProtectedPath(p, globs))) continue
    const note = noteFor(c.tool, c.input, cfg)
    const save = c.text.length - note.length
    if (c.text.length < cfg.minCharsToTrim || save <= 0) continue   // R0 体积门槛／不省就不动
    elig.push({ c, note, save, i })
  }

  // R2 分组：同键组里**位置最靠后**的那份算「最新」，其余都算命中。年龄条件（旧「这一页翻过去了」）随 `staleTurns` 一起作废（键本身本批删除）。
  // 出手时机仍然只有 R4 这一道闸门（规格 §四 R2 行），但**档线以上、保留窗外的同参重复即时出手**——
  // 这是裁定 R2 的要求：`dedup` 是正本里活着的键，若本批把 R2 清空就成了守卫查不出来的死旋钮（守卫只比「正本有、DEFAULTS 无」）。
  // Task 3 收窄它（分组键加回 offset/limit ＋ 只在头部一档内 ⇒ 分段续读不再互相取代）。
  const newest: Record<string, number> = {}
  if (cfg.dedup) {
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i]
      if (c.status !== "completed") continue
      const k = groupKeyOf(c.tool, c.input)
      if (newest[k] === undefined || i > newest[k]) newest[k] = i
    }
  }

  // R4① 水位闸门：不紧张 ⇒ 整轮静默不动（skip 留空、cut 留 0——「没必要动」与「动不了」在日志里必须分得开）。
  if (chars < winChars * cfg.watermarkPct) return out

  // R4② 量化档线：k_max＝floor((N − keepResults) / step)；取最小的 k 使「裁掉序号 ≤ k×step 的候选后 ρ ≤ targetPct」；
  // k_max 也压不回目标线就取 k_max（越过水位说明压力是真的，能省多少省多少，别把最后的余量留给有损摘要）。
  const nOut = Math.max(0, nCompleted - cfg.keepResults)   // 保留窗外的条数；C ≤ N−keepResults 恒成立 ⇒「最近 keepResults 条永不裁」是推论
  const maxCut = Math.floor(nOut / step)
  const bandSave: number[] = new Array(maxCut).fill(0)     // 每档能省多少（按候选序号归档，档＝step 条）
  for (const e of elig) {
    const b = Math.floor((e.c.seq - 1) / step)
    if (b >= 0 && b < maxCut) bandSave[b] += e.save
  }
  const target = winChars * cfg.targetPct
  let acc = 0, cut = 0
  for (let b = 0; b < maxCut; b++) { acc += bandSave[b]; if (chars - acc <= target) { cut = b + 1; break } }
  if (cut === 0) cut = maxCut                              // 压不回目标线 ⇒ 全用上（R4 的补洞）。这一行是「能省多少省多少」的唯一落点
  out.cut = cut
  const cutSeq = cut * step

  const edits: Edit[] = []
  for (const e of elig) {
    const isDup = cfg.dedup === true && e.i !== newest[groupKeyOf(e.c.tool, e.c.input)]
    // R1＝档线以下（序号 ≤ cutSeq）；R2＝同参重复里的旧份，窗外即动（上面注释）。
    // 两条都吃保留窗：seq > nOut 一律不动（规格 §五「窗内、档线以上都不动手」），所以「最新一份在窗里」天然安全。
    if (!(e.c.seq <= cutSeq || (isDup && e.c.seq <= nOut))) continue
    const rule = isDup ? "R2" : "R1"
    // 结构前置检查 ②（规格 §八）：要动的这一条找不到对应 call ⇒ 半个配对被删是事故级错误，放弃整轮
    if (!e.c.hasCall) { out.skip = "pairing"; out.edits = []; out.savedChars = 0; out.cut = 0; return out }
    edits.push({ messageIndex: e.c.mi, partIndex: e.c.pi, value: e.note, rule, savedChars: e.save })
  }
  edits.sort((a, b) => a.messageIndex - b.messageIndex || a.partIndex - b.partIndex)
  out.edits = edits
  out.savedChars = edits.reduce((s, x) => s + x.savedChars, 0)
  return out
}

// 唯一的写动作：只换 result.value 一个字段。
// 为什么这样写：规格 §三——不增删 part、不整块替换 result 对象，配对与未知字段都原样留着；
// 同行 furl-ctx 因「替换文本没镜像原输出形状」被宿主整条丢掉（上游 issue #68951），形状保持不是洁癖。
// 判据在这里**再写一遍**（而不是靠 decide 先筛过）：写侧自己把住「只认 {type:"text",value:字符串}」，
// decide 将来放宽或被人复用时，改坏请求这条路仍然不通——落不了手就返回少的条数，日志里的 pruned 因此不会虚报。
export function apply(messages: any[], edits: Edit[]): number {
  let n = 0
  if (!Array.isArray(messages)) return 0
  for (const e of edits || []) {
    // 载荷必须先是字符串：写成 undefined 时 JSON.stringify 会整键丢掉，正撞上面注释警告的「替换文本没镜像原输出形状」
    if (!e || typeof e.value !== "string") continue
    const m = messages[e.messageIndex]
    const part = m && Array.isArray(m.content) ? m.content[e.partIndex] : null
    // 只写「结果部件」：call 部件即便带了 result 字段也不属于我们的写面
    if (!part || (part.type !== "tool-result" && part.type !== "tool-error")) continue
    const r = part.result
    if (!r || typeof r !== "object" || r.type !== "text" || typeof r.value !== "string") continue
    try { r.value = e.value } catch (e2) { continue }
    n++
  }
  return n
}
