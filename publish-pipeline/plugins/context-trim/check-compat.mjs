// context-trim 形态漂移守卫（规格 §9.3 三条 + 1008 两轮评审追加的四条静态守卫）。
// 只声称本机测得到的事：本机守卫**实际读到的那一份**宿主发布类型（1017 前＝HOME 下的 1.18.31）里没有 ctx.session
// 的钩子事件类型 ⇒ 打印 NOT COVERED，那一面由规格 §9.2 第 0 步的真机探针对冲，这里不装作验过。
// （1008 就地订正：原句把「1.18.31 两份／1.18.32 goal 树」并列说成守卫的读数，其实守卫只读首个命中的一份、
// 缓存分支在本机永远够不到；1.18.32 那半句是一次性人工核对，出处 task-6-review.md §要求6。）
// ⚠ 1017 本机状态改指：公司机卸了 OpenCode、改由 OpenChamber 承接。宿主落点因此从 `D:\OpenCode\*` 换成
// `D:\OpenChamber\*`（下方 CANDIDATES／CACHE_ROOTS 跟着改）。**1017 当时**这台机没有宿主 d.ts——OpenChamber
// 带的是单体 `App\resources\opencode-cli\opencode.exe`（实测 v2.0.29），`config\` 下没有 node_modules、
// `opencode.json` 里也没有 plugins 数组 ⇒ 两条候选＋缓存分支全都够不到 ⇒ 守卫退 2 打印 NOT VERIFIED 是**如实报**，
// 不是插件坏了。要让宿主侧三条重新有读数，得往 `D:\OpenChamber\config\node_modules` 装一份真的
// `@opencode-ai/plugin`，或另议「仓内钉一份已发布快照作最后候选」（快照≠本机宿主，打印必须标出来源）。
// ✅ 1126 已按这条装上：`npm install --prefix D:\OpenChamber\config @opencode-ai/plugin@1.19.6
//    --no-save --no-package-lock` ⇒ 宿主侧三条恢复读数（31 条全过）。⚠ 这是**机器级**状态、不进仓也不进包：
//    换机/重装/宿主升级后可能又缺，那时 selfcheck 1v 会转黄并打印「宿主面本次无输入」，照本段重装即可，别去改判据。
// 退出码：0＝全过；1＝漂移；2＝本机找不到宿主 v2 类型——「这次什么都没验」必须响，绝不静默全绿。
// 跑：runtime\node\node.exe publish-pipeline\plugins\context-trim\check-compat.mjs
// 自测：同上加 --selftest。自带红例覆盖的全是**材料侧**四条静态守卫（README 锚句／正本配置／index.ts／trim.ts，
// 逐条清单以 --selftest 打印的 RED-OK 行为准；宿主侧三条的夹具另说，见下一行）。
// 宿主侧三条（Plugin 含 id／含 setup／找得到 Plugin 接口）读的是**库外** d.ts，自带红例够不到——它们的红证是一次性人工测量（H1/H2/H5，记录在 临时文件/sdd-context-trim/task-6-review.md）。
// 另有一条 --no-host 子进程证「没有宿主机型 ⇒ 退 2 并明说这次什么都没验」。
// 红例喂的是 临时文件\_ctcompat-selftest-*\ 里的**临时副本**，tracked 文件全程只读；跑完当场删副本，
// 删不净＝判负（与 test-context-trim.mjs 同规的诚实红），不静默攒残骸。
import fs from "node:fs"
import path from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WS_ROOT = path.resolve(HERE, "..", "..", "..")
const SELFTEST = process.argv.indexOf("--selftest") >= 0
const NO_HOST = process.argv.indexOf("--no-host") >= 0 // 仅供 --selftest 的子进程：证明「宿主类型缺失⇒响＋退 2」这条分支是活的

// 两条候选指的是**同一个物理位**：1017 实测 `~/.config/opencode` 与 `~/.cache/opencode` 是指向
// `D:\OpenChamber\config`／`D:\OpenChamber\cache` 的联接（lstat＋readlink）。第 2 条写死物理路径不为重复命中，
// 是为联接断掉（换机／重装后没人重建）时还剩第二条腿——那种情况下第 1 条静默落空、守卫会误报「什么都没验」。
const CANDIDATES = [
  path.join(homedir(), ".config", "opencode", "node_modules", "@opencode-ai", "plugin", "dist", "v2", "promise", "plugin.d.ts"),
  "D:/OpenChamber/config/node_modules/@opencode-ai/plugin/dist/v2/promise/plugin.d.ts",
]
const CACHE_ROOTS = [
  path.join("D:", "OpenChamber", "cache", "npm"),
  path.join(homedir(), ".cache", "opencode", "npm"),
]
const DTS_TAIL = ["node_modules", "@opencode-ai", "plugin", "dist", "v2", "promise", "plugin.d.ts"]

// 缓存布局两种都要试：root/<pkg>/<安装目录>/… 与 scoped 的 root/<scope>/<pkg>/<安装目录>/…。
// 1017 前本机唯一那份 1.18.32（goal 插件树，三层）——分支看着在、实际是死的。
function fromCache() {
  const out = []
  for (const root of CACHE_ROOTS) {
    let s1 = []
    try { s1 = fs.readdirSync(root) } catch (e) { continue }
    for (const a of s1) {
      let s2 = []
      try { s2 = fs.readdirSync(path.join(root, a)) } catch (e) { continue }
      for (const b of s2) {
        out.push(path.join(root, a, b, ...DTS_TAIL))
        let s3 = []
        try { s3 = fs.readdirSync(path.join(root, a, b)) } catch (e) {}
        for (const c of s3) out.push(path.join(root, a, b, c, ...DTS_TAIL))
      }
    }
  }
  return out
}

function findHostTypes() {
  for (const p of CANDIDATES.concat(fromCache())) {
    try { if (fs.statSync(p).isFile()) return { file: p, text: fs.readFileSync(p, "utf8") } } catch (e) {}
  }
  return null
}

const MAT_FILES = ["index.ts", "trim.ts", "context-trim.jsonc", "README.md"]
function readMaterial(dir) {
  const m = { dir }
  for (const f of MAT_FILES) m[f] = fs.readFileSync(path.join(dir, f), "utf8")
  return m
}

// ---- 词表提取：README ↔ 代码两侧各提一份，提取失效本身就判红（守卫不许「什么都没提到＝过」） ----
function readmeVocab(readmeText, anchor) {
  const line = readmeText.split(/\r?\n/).find((l) => l.indexOf(anchor) >= 0)
  if (!line) return null
  const after = line.slice(line.indexOf(anchor) + anchor.length)
  const set = new Set()
  for (const mt of after.matchAll(/`([^`]+)`/g)) {
    const tok = mt[1]
    if (tok === "-") { set.add(tok); continue }
    const lt = tok.indexOf("<")
    // README 用 `<...>` 表「这一档还带值」：error:<异常首行> 归一成像代码产出值 error:
    if (lt > 0 && /^[a-z][A-Za-z0-9_-]*:?$/.test(tok.slice(0, lt))) { set.add(tok.slice(0, lt).replace(/:$/, "") + ":"); continue }
    if (/^[a-z][A-Za-z0-9_:-]*$/.test(tok)) set.add(tok)
  }
  return set.size ? set : null
}

function codeSkipped(m) {
  const s = new Set()
  for (const x of m["trim.ts"].matchAll(/reason:\s*"([A-Za-z][A-Za-z0-9_-]*)"/g)) s.add(x[1])
  for (const x of m["trim.ts"].matchAll(/\.skip\s*=\s*"([A-Za-z][A-Za-z0-9_-]*)"/g)) s.add(x[1])
  for (const x of m["index.ts"].matchAll(/\bskip\s*=\s*"([A-Za-z][A-Za-z0-9_-]*:)"/g)) s.add(x[1])
  if (/\bskip\s*\|\|\s*"-"/.test(m["index.ts"])) s.add("-")
  return s
}

function codeCfg(m) {
  const s = new Set()
  for (const x of m["index.ts"].matchAll(/cfgState:\s*"([a-z]+)"/g)) s.add(x[1])
  for (const x of m["index.ts"].matchAll(/\?\s*"([a-z]+)"\s*:\s*"([a-z]+)"/g)) { s.add(x[1]); s.add(x[2]) }
  return s
}

// ---- 静态守卫本体：喂 material＋真 trim.ts 模块（DEFAULTS／stripComments／renderNote／parseConfig 全取真的，不文本模拟） ----
function staticGuards(m, mods, need, notes) {
  // ① 我们自己的形态（规格 §9.3① 的后半；0929 fork 的死因就是 V1 函数式导出被 SchemaError 拒载）
  need("index.ts 是 export default 普通对象", /export\s+default\s*\{/.test(m["index.ts"]))
  need("index.ts 声明 id", /id:\s*"context-trim"/.test(m["index.ts"]))
  need("index.ts 声明 setup", /async\s+setup\s*\(/.test(m["index.ts"]))
  // ② 依赖面（零依赖合同：0926 实测 import 宿主包⇒静默 failed to load plugin；node: 之外的包同样不通）
  need("index.ts 不 import @opencode-ai/plugin", !/from\s*"@opencode-ai\/plugin/.test(m["index.ts"]))
  need("trim.ts 零 import", !/^\s*import\s/m.test(m["trim.ts"]))
  const ALLOWED = ["node:fs/promises", "node:path", "node:url", "./trim.ts"]
  const specs = [...m["index.ts"].matchAll(/(?:^|\n)\s*import\b[^\n]*?\bfrom\s*"([^"]+)"/g)].map((x) => x[1])
  need("index.ts 的 import 提取生效（守卫没瞎）", specs.length > 0, "提到 0 条——提取正则和源码写法对不上了")
  const badSpecs = specs.filter((s) => ALLOWED.indexOf(s) < 0)
  need("index.ts 只 import 白名单说明符", badSpecs.length === 0, "多出：" + badSpecs.join(","))

  // ③④ 依赖真 trim.ts 的两条：正本死旋钮差集＋说明句硬要求。模块拿不到＝守卫自己判红，不许悄悄跳过。
  if (!mods) {
    need("trim.ts 可被 Node 导入（DEFAULTS／stripComments／renderNote 都从它取）", false, "导入失败＝这两条静态守卫没有真值源")
    return
  }
  let raw = null
  let rawErr = ""
  try { raw = JSON.parse(mods.stripComments(m["context-trim.jsonc"])) } catch (e) { rawErr = String((e && e.message) || e) }
  need("配置正本 stripComments＋JSON.parse 收得下", rawErr === "", rawErr)
  let parsed = null
  try { parsed = mods.parseConfig(m["context-trim.jsonc"]) } catch (e) {}
  need("配置正本 parseConfig 收得下", !!parsed)
  if (raw) {
    const dKeys = Object.keys(mods.DEFAULTS)
    const extra = Object.keys(raw).filter((k) => dKeys.indexOf(k) < 0)
    need("配置正本没有 DEFAULTS 之外的键（死旋钮）", extra.length === 0, "死键：" + extra.join(","))
    // ③ 两句说明句。地板（Task 6 修复轮 1／Minor-1）：这段原先整块套在「note 是对象」之内，正本一删 note
    // 就有十来条断言静默消失、守卫仍报全过。现在：写了但非对象 ⇒ 当场判负（理由指 note 类型）；压根没写 ⇒
    // 改判 DEFAULTS.note 的两句（真值源仍是能跑的那两份句子）并在输出里明说来源——哪一格都不许静默跳过。
    const noteIsObj = !!raw.note && typeof raw.note === "object" && !Array.isArray(raw.note)
    need("正本 note 写了就得是对象（非对象＝parseConfig 会整份失败）", raw.note === undefined || noteIsObj,
      "note 的类型＝" + (raw.note === null ? "null" : Array.isArray(raw.note) ? "array" : typeof raw.note))
    if (noteIsObj) {
      const nExtra = Object.keys(raw.note).filter((k) => k !== "rerun" && k !== "plain")
      need("note 没有 rerun/plain 之外的子键（死旋钮）", nExtra.length === 0, "死键：" + nExtra.join(","))
    } else {
      notes.push(raw.note === undefined
        ? "正本未写 note ⇒ 本次按 DEFAULTS.note 的两句检查（地板：原先这段会整块静默跳过）"
        : "正本 note 类型不对（已判负）⇒ 句子条款本次按 DEFAULTS.note 检查")
    }
    const effNote = noteIsObj ? raw.note : mods.DEFAULTS.note
    for (const k of ["rerun", "plain"]) {
      const v = effNote[k]
      need("note." + k + " 存在且是字符串", typeof v === "string" && v.length > 0, "（来源 " + (noteIsObj ? "正本" : "DEFAULTS") + "）note." + k + " 缺失或类型不对")
      if (typeof v === "string") {
        // 抓的是「正本里写了、运行时 parseConfig 却静默丢掉」那种不报错的失败——直接读原始值判，不判渲染结果。
        need("note." + k + " 不含标记字符 @<>", /[@<>]/.test(v) === false, "含标记＝parseConfig 会丢这个键、静默用默认句")
        need("note." + k + " 不含句柄/标识符形状", !/#\d|\brecall\s*\(/.test(v))
        const names = mods.DEFAULTS.rerunSafeTools.concat(mods.BASE_PROTECT_TOOLS, ["shell"])
        const lens = names.map((n) => mods.renderNote(v, n).length)
        need("note." + k + " 渲染后 ≤80 字", Math.max.apply(null, lens) <= 80, "最长 " + Math.max.apply(null, lens) + " 字")
        need("note." + k + " 没被 parseConfig 静默丢弃", !!parsed && parsed.note[k] === v, parsed ? "parseConfig 吃进去的值≠正本写的那句" : "parseConfig 整份没读成（见上一条），生效句子无法确认")
      }
    }
  }

  // ⑤ 日志词表对账（README §四 是 Task 7 判读日志的唯一索引；漂了即报）
  const cs = codeSkipped(m)
  need("skipped= 代码侧提取生效（≥5 个值）", cs.size >= 5, "只提到 " + cs.size + " 个：" + [...cs].join(","))
  const rs = readmeVocab(m["README.md"], "`skipped` 取值：")
  need("README §四 skipped 词表锚点提取生效", !!rs && rs.size >= 5, "锚句「`skipped` 取值：」找不到或提出 0 个值")
  if (cs.size >= 5 && rs) {
    const onlyCode = [...cs].filter((x) => !rs.has(x))
    const onlyReadme = [...rs].filter((x) => !cs.has(x))
    need("skipped= 词表 README↔代码一致", onlyCode.length === 0 && onlyReadme.length === 0,
      "代码产出 README 没列：" + (onlyCode.join(",") || "无") + "｜README 列了代码产不出：" + (onlyReadme.join(",") || "无"))
  }
  const cc = codeCfg(m)
  need("cfg= 代码侧提取生效（≥2 个值）", cc.size >= 2, "只提到 " + cc.size + " 个：" + [...cc].join(","))
  const rc = readmeVocab(m["README.md"], "`cfg` 取值：")
  need("README §四 cfg 词表锚点提取生效", !!rc && rc.size >= 2, "锚句「`cfg` 取值：」找不到或提出 0 个值")
  if (cc.size >= 2 && rc) {
    const onlyCode = [...cc].filter((x) => !rc.has(x))
    const onlyReadme = [...rc].filter((x) => !cc.has(x))
    need("cfg= 词表 README↔代码一致", onlyCode.length === 0 && onlyReadme.length === 0,
      "代码产出 README 没列：" + (onlyCode.join(",") || "无") + "｜README 列了代码产不出：" + (onlyReadme.join(",") || "无"))
  }
}

// ---- 宿主类型（规格 §9.3①前半＋③）----
function hostChecks(host, need, notes) {
  const t = host.text
  const pm = t.match(/interface\s+Plugin\s*\{([\s\S]*?)\n\}/)
  need("宿主类型里找得到 Plugin 接口（导出形态才可比对）", !!pm, host.file)
  if (pm) {
    need("宿主 Plugin 仍含 id: string", /\breadonly\s+id\s*:\s*string\b/.test(pm[1]), host.file)
    need("宿主 Plugin 仍含 setup(…)", /\breadonly\s+setup\s*:\s*\(/.test(pm[1]), host.file)
  }
  const hasSessionHook = /\bsession\b/.test(t) && /\bhook\b/.test(t)
  if (hasSessionHook) {
    // 将来宿主发布 session/context 钩子事件类型时这一面才生效（规格 §9.3②）
    for (const key of ["tool-result", "tool-call", "toolCallId", "toolName"]) {
      need("宿主类型里仍有 " + key, t.indexOf(key) >= 0, "我们的 classify()/callIdOf() 判据要跟着改")
    }
  } else {
    notes.push("NOT COVERED: ctx.session 不在已找到的宿主发布类型里（" + host.file + "）；该面由真机第 0 步探针对冲")
  }
}

// ================= 主流程（真 tracked 文件，只读） =================
const fails = []
let ran = 0
const need = (name, cond, extra) => { ran++; if (!cond) fails.push(name + (extra ? " :: " + extra : "")) }
const notes = []

let mods = null
try { mods = await import("./trim.ts") } catch (e) { mods = null }
let mat = null
try { mat = readMaterial(HERE) } catch (e) {
  console.log("FAIL  材料文件读不到 :: " + ((e && e.message) || e))
  process.exit(1)
}
staticGuards(mat, mods, need, notes)

const host = NO_HOST ? null : findHostTypes()
if (!host) {
  console.log("NOT VERIFIED: 本机找不到 @opencode-ai/plugin 的 v2 promise 类型 ⇒ 形态守卫这次什么都没验")
  fails.push("宿主类型缺失")
} else {
  hostChecks(host, need, notes)
}

for (const n of notes) console.log(n)

// ================= --selftest：逐条证明「能红」（红例只喂临时副本；覆盖范围＝材料侧，见文件头注） =================
if (SELFTEST) {
  let dir = ""
  const stFails = []
  const stNotes = []
  let caseCount = 0
  try {
    dir = path.join(WS_ROOT, "临时文件", "_ctcompat-selftest-" + process.pid + "-" + Date.now())
    fs.mkdirSync(dir, { recursive: true })
    for (const f of MAT_FILES) fs.copyFileSync(path.join(HERE, f), path.join(dir, f))
    const runStatic = () => {
      const got = []
      staticGuards(readMaterial(dir), mods, (name, cond, extra) => { if (!cond) got.push(name + (extra ? " :: " + extra : "")) }, stNotes)
      return got
    }
    const ctl = runStatic()
    if (ctl.length) stFails.push("selftest 正例对照不绿（临时副本没改任何东西就该全过） :: " + ctl.join(" | "))
    else console.log("[selftest] GREEN 未改动的临时副本全过 ⇒ 下面每条红都是那一个变异点造成的")
    const cases = [
      { label: "正本配置带死旋钮 errorTurns", file: "context-trim.jsonc", from: `"dedup": true,`, to: `"dedup": true, "errorTurns": 4,`, guard: "配置正本没有 DEFAULTS 之外的键（死旋钮）" },
      // 1009 计划 V2 Task 1：说明句去掉了旧句里「与后续结论无关」那半句 ⇒ 这里的锚点字面量跟着改（判据与 need(...) 一字未动，裁定 R3）。
      { label: "正本说明句带 <b>/@x@（parseConfig 只会静默丢，静态层必须抓住）", file: "context-trim.jsonc", from: `"plain": "（较早的 {tool} 输出已在发送前省略。）"`, to: `"plain": "（较早的 {tool} 输出已在发送前省略。<b>@x@）"`, guard: "note.plain 不含标记字符 @<>" },
      { label: "note 里藏死旋钮（plain 改名 plainx）", file: "context-trim.jsonc", from: `"plain": "（较早的 {tool} 输出已在发送前省略。）"`, to: `"plainx": "（较早的 {tool} 输出已在发送前省略。）"`, guard: "note 没有 rerun/plain 之外的子键（死旋钮）" },
      { label: "README 词表漏了 frozen", file: "README.md", from: "、`frozen`、", to: "、", guard: "skipped= 词表 README↔代码一致" },
      { label: "代码把 nolocation 改名 no-dir（README 没跟）", file: "trim.ts", from: `reason: "nolocation"`, to: `reason: "no-dir"`, guard: "skipped= 词表 README↔代码一致" },
      { label: "代码把 cfg 的 lastgood 改名 lastgoodv", file: "index.ts", from: `: "lastgood"`, to: `: "lastgoodv"`, guard: "cfg= 词表 README↔代码一致" },
      { label: "index.ts import 白名单外的 node 内置", file: "index.ts", from: `import fs from "node:fs/promises"`, to: `import osProbe from "node:os"\nimport fs from "node:fs/promises"`, guard: "index.ts 只 import 白名单说明符" },
      { label: "index.ts import 宿主包（接上就静默不加载）", file: "index.ts", from: `import fs from "node:fs/promises"`, to: `import { Plugin } from "@opencode-ai/plugin"\nimport fs from "node:fs/promises"`, guard: "index.ts 不 import @opencode-ai/plugin" },
      { label: "index.ts 不再是 export default 对象（0929 fork 同款死法）", file: "index.ts", from: `export default {`, to: `export const plugin = {`, guard: "index.ts 是 export default 普通对象" },
      { label: "index.ts 的 id 改名", file: "index.ts", from: `id: "context-trim",`, to: `id: "ct",`, guard: "index.ts 声明 id" },
      { label: "setup 不再 async", file: "index.ts", from: `async setup(ctx: any)`, to: `setup(ctx: any)`, guard: "index.ts 声明 setup" },
      { label: "trim.ts 被加了 import（纯函数承诺破）", file: "trim.ts", from: `export interface NoteCfg`, to: `import p2 from "node:path"\nexport interface NoteCfg`, guard: "trim.ts 零 import" },
      { label: "正本 note 写成非对象（句子条款的地板：类型必须指得出来）", file: "context-trim.jsonc", from: `"note": {`, to: `"note": "oops", "noteDead": {`, guard: "正本 note 写了就得是对象" },
    ]
    caseCount = cases.length
    for (const c of cases) {
      const fp = path.join(dir, c.file)
      const orig = fs.readFileSync(fp, "utf8")
      const cnt = orig.split(c.from).length - 1
      if (cnt !== 1) { stFails.push("selftest 用例锚点漂移 :: " + c.label + " 锚「" + c.from + "」在 " + c.file + " 出现 " + cnt + " 次"); continue }
      fs.writeFileSync(fp, orig.replace(c.from, c.to))
      const got = runStatic()
      fs.writeFileSync(fp, orig)
      const hit = got.find((x) => x.indexOf(c.guard) === 0)
      if (hit) console.log("[selftest] RED-OK " + c.label + " ⇒ " + hit)
      else stFails.push("selftest 用例没能红 :: " + c.label + " 期望守卫「" + c.guard + "」没判负（该轮输出：" + (got.join(" | ") || "全绿") + "）")
    }
    if (stNotes.length) console.log("[selftest] NOTE " + [...new Set(stNotes)].join(" ｜ "))
    const sub = spawnSync(process.execPath, [path.join(HERE, "check-compat.mjs"), "--no-host"], { encoding: "utf8", timeout: 90000 })
    const subOut = ((sub.stdout || "") + (sub.stderr || "")).split(/\r?\n/).filter((l) => /NOT VERIFIED|^FAIL/.test(l))
    if (sub.status === 2 && subOut.some((l) => /NOT VERIFIED/.test(l))) console.log("[selftest] RED-OK 宿主类型缺失分支 ⇒ 退 " + sub.status + "，stdout：" + subOut.join(" ｜ "))
    else stFails.push("selftest 退 2 分支没能红 :: 退出码=" + sub.status + " 输出=" + subOut.join(" ｜ "))
  } catch (e) {
    stFails.push("selftest 过程异常 :: " + ((e && e.message) || e))
  } finally {
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch (e) {}
      // 残骸计入失败（Task 6 修复轮 1／Minor-5：与 test-context-trim.mjs 同规的「诚实红」）。
      // 本守卫自修复轮 1 起每次 selfcheck 都会跑，静默攒 _ctcompat-selftest-* 比套件那边更不能忍；
      // 删不净时手动删一个目录即可（路径随 FAIL 行打印）。
      if (fs.existsSync(dir)) stFails.push("selftest 临时副本没删净（Windows 占用下 rm 静默失败）⇒ 诚实红，别改成宽容；手动删：" + dir)
    }
  }
  console.log("selftest 汇总：红例 " + caseCount + " 条＋正例对照 1 条＋退 2 分支 1 条，不符预期 " + stFails.length + " 条")
  fails.push(...stFails)
}

if (!fails.length) console.log("形态守卫：" + ran + " 条全过；宿主类型＝" + (host ? host.file : "（--no-host 模拟缺失）"))
for (const f of fails) console.log("FAIL  " + f)
process.exit(fails.length ? (host ? 1 : 2) : 0)
