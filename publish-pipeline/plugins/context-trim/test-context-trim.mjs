// context-trim 离线夹具测：不起 OpenCode、不花模型调用。退出码非 0＝有断言失败。
import {
  DEFAULTS, BASE_PROTECT_TOOLS, BASE_PROTECT_GLOBS,
  stripComments, parseConfig, shouldRunFor,
  normalizePath, globToRegex, compileGlobs, isProtectedPath, pathFields, rerunSafe, noteFor, renderNote,
  decide, classify, groupKeyOf, callIdOf, isCallPart, apply,
} from "./trim.ts"

let passed = 0
let failed = 0
export function ok(name, cond, extra) {
  if (cond) { passed++; return }
  failed++
  console.log("FAIL  " + name + (extra ? "  ::  " + extra : ""))
}
function eq(name, got, want) { ok(name, got === want, "got " + JSON.stringify(got) + " want " + JSON.stringify(want)) }
function throws(name, fn) {
  let e = null
  try { fn() } catch (x) { e = x }
  ok(name, !!e, e ? "" : "期望抛错但没有")
  return e
}
import { WS_ROOT } from '../../lib/wsroot.js'

export function done() {
  console.log("PASS=" + passed + " FAIL=" + failed)
  process.exit(failed ? 1 : 0)
}

// ---- Task 1：配置 ----
eq("stripComments 去行注释", stripComments('{ "a": 1 // x\n}'), '{ "a": 1 \n}')
eq("stripComments 不去字符串里的斜杠", stripComments('{"a":"http://x"}'), '{"a":"http://x"}')
eq("stripComments 去块注释", stripComments('{/*c*/"a":1}'), '{"a":1}')
eq("默认 minRequestChars（未写的键走 DEFAULTS）", parseConfig("{}").minRequestChars, 24000)
eq("覆盖 minRequestChars", parseConfig('{"minRequestChars":3}').minRequestChars, 3)
eq("追加项与基线并存", parseConfig('{"protectTools":["foo"]}').protectTools.join(","), "foo")
eq("基线保护工具在常量里", BASE_PROTECT_TOOLS.indexOf("write") >= 0, true)
eq("基线保护名单逐字＝本机实测五项", BASE_PROTECT_TOOLS.join(","), "write,edit,question,skill,subagent")
eq("可重跑白名单逐字＝本机实测五项", DEFAULTS.rerunSafeTools.join(","), "read,grep,glob,webfetch,websearch")
eq("基线保护 glob 在常量里", BASE_PROTECT_GLOBS.indexOf("知识库/**") >= 0, true)
throws("已知键类型错判负", () => parseConfig('{"minRequestChars":"8"}'))
// 未知键是**故意**忽略的（配置正本可能带本版本还不认识的键，判负会让整个插件起不来）；上面那条喂的是已知键错类型。
eq("未知键忽略＝前向兼容", parseConfig('{"来自未来的键":{"a":1},"minRequestChars":2}').minRequestChars, 2)
throws("负阈值判负", () => parseConfig('{"minCharsToTrim":-1}'))
throws("非对象判负", () => parseConfig("[1,2]"))
throws("坏 JSON 判负", () => parseConfig("{"))
eq("note 未写的子键取 DEFAULTS 的那句", parseConfig('{"note":{"plain":"x"}}').note.rerun, DEFAULTS.note.rerun)
eq("disabledFor 命中副本目录", shouldRunFor("D:\\PublishHub\\x", DEFAULTS).run, false)
// Windows 路径大小写不敏感，glob 那侧的正则又一律带 i ⇒ 前缀比较也必须大小写不敏感，两套判据不能各说各话。
eq("disabledFor 大小写不敏感", shouldRunFor("d:\\publishhub\\x", DEFAULTS).run, false)
// WS_ROOT 走的是 CJS 具名导出（cjs-module-lexer 静态嗅探），断了会绑成 undefined——而 shouldRunFor(undefined) 照样返回 run:true，
// 下一条就成了恒真。所以先单独断言它是个非空字符串，别让「不误伤正本」这条退化成没验。
ok("WS_ROOT 绑上了真实根", typeof WS_ROOT === "string" && WS_ROOT.length > 0, JSON.stringify(WS_ROOT))
eq("disabledFor 不误伤正本", shouldRunFor(WS_ROOT, DEFAULTS).run, true)
eq("enabled:false 全局关", shouldRunFor(WS_ROOT, { ...DEFAULTS, enabled: false }).run, false)

// ---- Task 5 修复轮 1／F1：认不出目录＝不裁（这道闸唯一的职责是豁免，方向必须是这样）----
{
  const nolocation = (label, dir) => {
    const g = shouldRunFor(dir, DEFAULTS)
    ok(label, g.run === false && g.reason === "nolocation", "got " + JSON.stringify(g))
  }
  nolocation("目录缺失 ⇒ 不裁（nolocation）", undefined)
  nolocation("空串目录同样不裁", "")
  nolocation("非字符串目录同样不裁", 123)
  // 终评 Minor-1：判空必须做在归一化**之后**——`"   "` 与 `"/"` 归一化后都是空串，原先只查 `dir === ""` 会把它们放行到 run:true。
  nolocation("纯空白目录同样不裁（归一化后为空）", "   ")
  nolocation("斜杠目录同样不裁（归一化后为空）", "/")
  // 反向对照：上面三条不是把闸整个关死——认得出目录时放行照旧、豁免目录给的理由词也照旧。
  eq("目录认得出 ⇒ 照常放行（反向对照）", shouldRunFor("D:/WS", DEFAULTS).run, true)
  eq("豁免目录仍先给 disabledFor（反向对照）", shouldRunFor("D:\\PublishHub\\x", DEFAULTS).reason, "disabledFor")
}

// ---- Task 2：路径与说明句 ----
// 路径夹具用 `D:/WS` 这种**假根**、不用真实工作空间根：门禁 check_hardcoded_root.js 对 publish-pipeline/ 是
// 【硬】判定，而它的 HIT_RE 大小写不敏感 ⇒ 归一后的期望串（整条小写）本身就是一次硬命中，selfcheck「1p」会整体变红。
// 换假根不动判据：这条要验的是「单反斜杠绝对路径能归一」＋「整条小写」，`WS`→`ws` 正好顶掉只折盘符的那种写法。
eq("反斜杠归一为正斜杠", normalizePath("D:\\WS\\知识库\\a.md"), "d:/ws/知识库/a.md")
eq("重复分隔符折叠", normalizePath("//x//y"), "/x/y")
eq("目录前缀 glob 命中深层", isProtectedPath(normalizePath("D:/ws/知识库/示例企业A/x.md"), compileGlobs(BASE_PROTECT_GLOBS)), true)
eq("裸文件名 glob 命中任意层", isProtectedPath(normalizePath("D:/ws/AGENTS.md"), compileGlobs(BASE_PROTECT_GLOBS)), true)
eq("publish-pipeline 受保护", isProtectedPath(normalizePath("D:/ws/publish-pipeline/scripts/x.js"), compileGlobs(BASE_PROTECT_GLOBS)), true)
eq("无关路径不命中", isProtectedPath(normalizePath("D:/ws/临时文件/a.png"), compileGlobs(BASE_PROTECT_GLOBS)), false)
eq("glob 单星不跨段", globToRegex("规范/*.md").test("规范/a.md"), true)
eq("glob 单星不跨段（反例）", globToRegex("规范/*.md").test("规范/子/a.md"), false)
eq("入参路径字段四种写法", pathFields({ filePath: "a", notebook_path_ignored: 1, path: "b" }).join("|"), "a|b")
eq("read 属可重跑", rerunSafe("read", {}, DEFAULTS), true)
eq("未知工具不属可重跑", rerunSafe("weird_tool", {}, DEFAULTS), false)
eq("幂等 bash 可重跑", rerunSafe("bash", { command: "git status --porcelain" }, DEFAULTS), true)
eq("非幂等 bash 不可重跑", rerunSafe("bash", { command: "git push origin main" }, DEFAULTS), false)
eq("空命令不可重跑", rerunSafe("bash", {}, DEFAULTS), false)
ok("说明句不含标记", !/[@<>]/.test(noteFor("bash", { command: "git push" }, DEFAULTS)))
ok("说明句 ≤80 字", noteFor("bash", { command: "git push" }, DEFAULTS).length <= 80)
eq("恶意工具名被消毒", noteFor("<svg onload=x>", {}, DEFAULTS).indexOf("工具") > 0, true)
// 工具名是按字面进模型上下文的，所以消毒判据不止 `@ < >` 三个字符：形如标识符/检索柄的名字同样整词换掉。
eq("正常工具名按字面保留", noteFor("todowrite", {}, DEFAULTS).indexOf("todowrite") > 0, true)
eq("会话 id 样的工具名换成工具", noteFor("ses_f1a0f6782ffeMEEVo3ksutSWzg", {}, DEFAULTS).indexOf("工具") > 0, true)
eq("带 @ 的工具名换成工具", renderNote("（较早的 {tool} 输出已省略。）", "user@host"), "（较早的 工具 输出已省略。）")
eq("空工具名换成工具", renderNote("（较早的 {tool} 输出已省略。）", ""), "（较早的 工具 输出已省略。）")

// ---- Task 2 评审修复（1008）：目录尾斜杠 glob／bash 复合命令／两句各自 ≤80 字／配置模板带标记 ----
// ①`目录/` 是运营改 protectPathGlobs 时最顺手的写法，而尾斜杠正好被 normalizePath 吃掉 ⇒ 分支永不触发＝整目录静默失去保护。
//   既断言命中、也断言它编译出的正则与 `目录/**` 逐字等价：只测命中的话，「碰巧被别的 glob 兜住」也算绿。
eq("目录尾斜杠 glob 命中深层", isProtectedPath(normalizePath("D:/ws/规范/a.md"), compileGlobs(["规范/"])), true)
eq("目录尾斜杠与 /** 等价", globToRegex("规范/").source, globToRegex("规范/**").source)
eq("目录尾斜杠不误伤同名前缀", isProtectedPath(normalizePath("D:/ws/规范.md"), compileGlobs(["规范/"])), false)
// ②说明句二分的全部意义就是别给重跑会毁数据/会二次对外生效的命令递刀 ⇒ 前缀必须成词，且命令里但凡有串联/控制符一律判不可重跑。
eq("bash 整条等于前缀可重跑", rerunSafe("bash", { command: "git status" }, DEFAULTS), true)
eq("bash 串联命令判不可重跑", rerunSafe("bash", { command: "git status && rm -rf x" }, DEFAULTS), false)
eq("bash 重定向判不可重跑", rerunSafe("bash", { command: "cat a.md > AGENTS.md" }, DEFAULTS), false)
eq("bash 串联推送判不可重跑", rerunSafe("bash", { command: "ls -la && git push origin main" }, DEFAULTS), false)
eq("bash 命令替换判不可重跑", rerunSafe("bash", { command: "cat $(ls)" }, DEFAULTS), false)
eq("前缀须成词（lsblob 不算 ls）", rerunSafe("bash", { command: "lsblob --force-delete" }, DEFAULTS), false)
ok("串联命令的说明句不给「重新执行」", noteFor("bash", { command: "git status && rm -rf x" }, DEFAULTS).indexOf("重新执行") < 0)
// ③规格 §四 那句约束管的是**两句**渲染后的文本，可重跑句更长、原先一条断言都没盖到它。
ok("说明句 ≤80 字（可重跑句·bash）", noteFor("bash", { command: "git status" }, DEFAULTS).length <= 80)
ok("说明句 ≤80 字（可重跑句·read）", noteFor("read", {}, DEFAULTS).length <= 80)
// ④note 模板是运营可改的配置文本，renderNote 只消毒 {tool}、管不到模板本身 ⇒ 标记从配置进来就直接进模型上下文，
//   所以在这道入口拒收；且**忽略单个键、不抛错**——抛会让整份配置一起被拒收（接线层据此沿用上一次读到的好配置，只有首次就读不到才用 DEFAULTS），比只忽略这一个键糟得多。
eq("配置里带标记的 plain 被忽略", parseConfig('{"note":{"plain":"省略 <b> 见 @x</b>"}}').note.plain, DEFAULTS.note.plain)
eq("配置里带标记的 rerun 被忽略", parseConfig('{"note":{"rerun":"重跑 @me"}}').note.rerun, DEFAULTS.note.rerun)
// 终评 Minor-2：空串／纯空白同样回落默认句——说明句是唯一允许注入模型的自然语言，空值会把任何 ≥1 字符的旧输出
// 换成空白（模型可见文本既无内容也无解释），而「不省就不动」只挡更长的值、挡不住这个方向。
eq("配置里空串 plain 被忽略（回落默认句）", parseConfig('{"note":{"plain":""}}').note.plain, DEFAULTS.note.plain)
eq("配置里纯空白 plain 被忽略（回落默认句）", parseConfig('{"note":{"plain":"   "}}').note.plain, DEFAULTS.note.plain)
eq("配置里干净的句子照常生效", parseConfig('{"note":{"plain":"较早的输出已省略。"}}').note.plain, "较早的输出已省略。")
ok("忽略后渲染仍零标记", !/[@<>]/.test(noteFor("read", {}, parseConfig('{"note":{"rerun":"看 <x> 再取"}}'))))

// ---- Task 3 前置裁定：rerunSafe 的破坏性参数黑名单 ----
// 前缀白名单担保的是**这条命令的意图**，担保不了它的参数：默认 idempotentPrefixes 里有 find、cat，而
// `find . -delete` 前缀成词、又不含任何 shell 操作符 ⇒ 旧判据放行，说明句便对一条删文件的命令写「需要时重新执行即可获取」。
// 与串联命令那条判据同一个方向：宁可少给一句提示，不可给模型递一次刀。
eq("白名单前缀带破坏性参数判不可重跑", rerunSafe("bash", { command: "find . -delete" }, DEFAULTS), false)
eq("常规参数不被黑名单误伤", rerunSafe("bash", { command: "git status --porcelain" }, DEFAULTS), true)

// ---- 夹具构造器（Task 4 复用）----
export function call(tool, id, input) { return { type: "tool-call", toolCallId: id, toolName: tool, input: input || {} } }
export function result(tool, id, value) { return { type: "tool-result", toolCallId: id, toolName: tool, result: { type: "text", value } } }
// 一轮 = 一条 assistant（带 call）+ 一条 user（带 result）。末尾第一条年龄 0，往前每轮 +1。
// 夹具**只构造 completed 一种部件**：真机实测（§9.2 第 0 步）失败的调用也是 type:"tool-result"、
// 只是 `result` 换了 `type`，那属于「写得动的字段之外」⇒ 由下面「非 text／非字符串不动」那条用例守着，不在这里另开一族形状。
export function turn(tool, id, value, input) {
  return [{ role: "assistant", content: [call(tool, id, input)] }, { role: "user", content: [result(tool, id, value)] }]
}
export function big(n) { return "x".repeat(n) }
export function mkTurns(specs) {
  const msgs = [{ role: "user", content: [{ type: "text", text: "开工" }] }]
  for (const s of specs) msgs.push(...turn(s.tool, s.id, s.value, s.input))
  msgs.push({ role: "assistant", content: [{ type: "text", text: "收尾" }] })
  return msgs
}
const cfgOf = (over) => ({ ...DEFAULTS, minRequestChars: 0, ...over })
// V2 夹具旋钮（计划 Task 2）：窗口压到 10 字符 ⇒ 水位（8 字符）与目标线（6 字符）**必然**越过，
// 老夹具因此只钉「档线／名单／门槛」而不掺水位。keepResults 0＋stepResults 1＝最紧的档（窗外全部进档线），
// 观测量等价于旧 `staleTurns: 0`；要钉「保留窗真在算」就把 keepResults 单独抬回去。
const HOT_MK = "p/m"
const hotCfg = (over) => cfgOf(Object.assign({ modelWindows: { [HOT_MK]: 4 }, charsPerToken: 2.5, keepResults: 0, stepResults: 1 }, over || {}))

// ---- Task 3：decide ----
{
  // 保留窗 8 条：窗外（最旧）两条进档线被裁，窗内一条不动
  const specs = []
  for (let i = 0; i < 10; i++) specs.push({ tool: "read", id: "c" + i, value: big(900), input: { path: "D:/ws/notes/f" + i + ".md" } })
  const d = decide(mkTurns(specs), hotCfg({ keepResults: 8 }), HOT_MK)
  eq("R1 只裁档线以下（保留窗外）的项", d.edits.length, 2)
  eq("R1 裁的是最旧两条", d.edits.map((e) => e.messageIndex).join(","), "2,4")
  eq("R1 规则标注", d.edits[0].rule, "R1")
  ok("R1 节省量为正", d.savedChars > 0)
}
{
  const d = decide(mkTurns([
    { tool: "bash", id: "a", value: big(900), input: { command: "git status" } },
    { tool: "bash", id: "b", value: big(900), input: { command: "git status" } },
  ]), hotCfg({ keepResults: 1 }), HOT_MK)
  eq("R2 同入参只留最新", d.edits.length, 1)
  ok("R2 保留的是较新那份", d.edits[0].messageIndex < 4)
}
{
  const d = decide(mkTurns([
    { tool: "read", id: "a", value: big(900), input: { path: "D:\\ws\\x.ts", offset: 1 } },
    { tool: "read", id: "b", value: big(900), input: { path: "D:/ws/x.ts", offset: 500 } },
  ]), hotCfg({ keepResults: 1 }), HOT_MK)
  eq("R2 对 read 按 path 归组（offset 不参与）", d.edits.length, 1)
  eq("read 分组键", groupKeyOf("read", { path: "D:\\ws\\x.ts", offset: 9 }), groupKeyOf("read", { path: "d:/ws/x.ts" }))
}
{
  const d = decide(mkTurns([
    { tool: "bash", id: "a", value: big(900), input: { command: "git push origin main" } },
  ]), hotCfg({}), HOT_MK)
  eq("档线以下的非幂等 bash 被裁", d.edits.length, 1)
  ok("但说明句不给「重新执行」", d.edits[0].value.indexOf("重新执行") < 0)
}
{
  const msgs = mkTurns([{ tool: "read", id: "a", value: big(900), input: { path: "D:/ws/知识库/口径.md" } }])
  eq("受保护路径不裁", decide(msgs, hotCfg({}), HOT_MK).edits.length, 0)
  eq("受保护工具不裁", decide(mkTurns([{ tool: "write", id: "a", value: big(900), input: {} }]), hotCfg({}), HOT_MK).edits.length, 0)
}
{
  const msgs = [{ role: "user", content: [{ type: "tool-result", toolCallId: "orphan", result: { type: "text", value: big(900) } }] }]
  msgs.push({ role: "assistant", content: [{ type: "text", text: "a" }] })
  msgs.push({ role: "assistant", content: [{ type: "text", text: "b" }] })
  const d = decide(msgs, hotCfg({}), HOT_MK)
  eq("孤儿 result ⇒ 整轮放弃", d.edits.length, 0)
  eq("放弃原因", d.skip, "pairing")
}
{
  const msgs = [{ role: "user", content: [{ type: "text", text: "开工" }] }]
  msgs.push({ role: "assistant", content: [call("read", "q1", { path: "D:/ws/notes/q1.md" })] })
  msgs.push({ role: "user", content: [{ type: "tool-result", toolCallId: "q1", toolName: "read", result: { type: "text", value: big(900) } }] })
  msgs.push({ role: "assistant", content: [call("read", "q2", { path: "D:/ws/notes/q2.md" })] })
  msgs.push({ role: "user", content: [{ type: "tool-result", result: { type: "text", value: big(900) } }] })
  msgs.push({ role: "assistant", content: [{ type: "text", text: "t1" }] })
  msgs.push({ role: "assistant", content: [{ type: "text", text: "t2" }] })
  const d = decide(msgs, hotCfg({}), HOT_MK)
  eq("结果部件没有任何 call-id ⇒ 整轮放弃", d.skip, "pairing")
  eq("放弃时一条编辑都不给", d.edits.length, 0)
}
const frozen = mkTurns([{ tool: "read", id: "a", value: big(900), input: { path: "D:/ws/z.md" } }])
Object.freeze(frozen)
eq("冻结数组 ⇒ 整轮不动", decide(frozen, hotCfg({}), HOT_MK).skip, "frozen")
eq("短请求 ⇒ 不动", decide(mkTurns([{ tool: "read", id: "a", value: big(900), input: { path: "D:/ws/z.md" } }]), { ...DEFAULTS, minRequestChars: 24000 }, HOT_MK).skip, "request-under-threshold")
eq("非数组 ⇒ 不动", decide(null, cfgOf({}), HOT_MK).skip, "shape")
eq("少于 3 条 ⇒ 不动", decide([{ role: "user", content: [] }], cfgOf({}), HOT_MK).skip, "shape")
// 失败词的**先后**也是判据：整请求门槛排在窗口判定之前⇒ 短会话即便查不到窗口也不该被报成 nowindow（日志只有一行，两个根因不能挤同一个词）。
eq("短请求门槛排在窗口判定之前（查不到窗口时仍报 request-under-threshold）",
   decide(mkTurns([{ tool: "read", id: "a", value: big(900), input: { path: "D:/ws/z.md" } }]), { ...DEFAULTS, minRequestChars: 24000 }, "no/such").skip, "request-under-threshold")
eq("小输出不裁", decide(mkTurns([{ tool: "read", id: "a", value: big(799), input: { path: "D:/ws/z.md" } }]), hotCfg({}), HOT_MK).edits.length, 0)
eq("dedup:false ⇒ 同参组不再挂 R2（只剩档线那一条、标注回到 R1）", decide(mkTurns([
  { tool: "read", id: "a", value: big(900), input: { path: "D:/ws/y.md" } },
  { tool: "read", id: "b", value: big(900), input: { path: "D:/ws/y.md" } },
]), hotCfg({ keepResults: 1, dedup: false }), HOT_MK).edits.map((e) => e.rule).join(","), "R1")
eq("dedup:true 对照：同一夹具挂的是 R2（上一条不是「永远只有 R1」）", decide(mkTurns([
  { tool: "read", id: "a", value: big(900), input: { path: "D:/ws/y.md" } },
  { tool: "read", id: "b", value: big(900), input: { path: "D:/ws/y.md" } },
]), hotCfg({ keepResults: 1 }), HOT_MK).edits.map((e) => e.rule).join(","), "R2")
eq("未知形态不认", classify({ type: "whatever" }), null)

// ---- Task 3 评审修复（1008）----
// ①（重要）唯一的写落点＝`result.value`，且**读侧判据与写侧共用同一条**：`result`＝{type:"text",value:字符串}。
//   规格 §三/§八 那句「只做字符串换字符串、不增删不改结构」是「不可能改坏请求」这条保证的全部来源；
//   判据一旦认到别的字段（`part.error`）或别的 `result.type` 上，后果是三头静默：apply 丢编辑、savedChars 虚报、门禁照样全绿。
//   真机实测（规格 §9.2 第 0 步，本机 CLI 2.0.24）：失败的工具调用**不是一种独立部件**——它照样是 type:"tool-result"，
//   只是 result＝{type:"content",value:非字符串}。要裁它就得改 `result.type` 这个判别字段 ⇒ 属规格「不做的事」，
//   下面这条把方向钉住：非 {type:"text",value:字符串} 的结果，decide 连坐标都不给。同场摆一条写得动的，免得整条断言恒真。
{
  const msgs = [{ role: "user", content: [{ type: "text", text: "开工" }] }]
  const push = (id, res) => {
    msgs.push({ role: "assistant", content: [call("shell", id, { command: "git status" })] })
    msgs.push({ role: "user", content: [{ type: "tool-result", toolCallId: id, name: "shell", result: res }] })
  }
  push("k1", { type: "content", value: [{ type: "text", text: "boom " + big(900) }] })
  push("k2", { type: "text", value: 42 })
  push("k3", { type: "text", value: big(900) })
  // 本机不出现、但读侧认得的第二种形状：`tool-error` 带 text 结果 ⇒ classify 给得出状态，而**没有规则发给它**（规则只发给 completed）。
  msgs.push({ role: "assistant", content: [call("shell", "k4", { command: "git status" })] })
  msgs.push({ role: "user", content: [{ type: "tool-error", toolCallId: "k4", name: "shell", result: { type: "text", value: big(900) } }] })
  msgs.push({ role: "assistant", content: [{ type: "text", text: "t1" }] })
  msgs.push({ role: "assistant", content: [{ type: "text", text: "t2" }] })
  const snapAll = JSON.stringify(msgs)
  const d = decide(msgs, hotCfg({}), HOT_MK)
  eq("非 text／非字符串的结果整条不动，只给写得动那条的坐标", d.edits.map((e) => e.messageIndex).join(","), "6")
  ok("classify 读侧仍认那种形状（只是没有规则发给它）", classify({ type: "tool-error", toolCallId: "k4", result: { type: "text", value: "boom" } })?.status === "error")
  eq("规则标注", d.edits[0].rule, "R1")
  eq("savedChars 不虚报＝目标旧值减去新值", d.edits[0].savedChars, big(900).length - d.edits[0].value.length)
  eq("savedChars 是各条之和", d.savedChars, d.edits.reduce((a, x) => a + x.savedChars, 0))
  eq("classify 不认 result.type=content", classify({ type: "tool-result", toolCallId: "k1", result: { type: "content", value: [] } }), null)
  eq("classify 不认 value 非字符串", classify({ type: "tool-result", toolCallId: "k2", result: { type: "text", value: 42 } }), null)
  eq("decide 纯读（三种结果同场的夹具）", JSON.stringify(msgs), snapAll)
}
{
  // 只有 part.error、没有 result.value ⇒ 写侧判据不认 ⇒ 整条不动（§八）。这条断言钉的是「不许留着那条双字段读法」：
  // 读侧宽容（认多种 call/键名写法）与写侧严格（只认 result.value 一个字段）是两件事，前者不能拿来当开后者的理由。
  const msgs = [{ role: "user", content: [{ type: "text", text: "开工" }] }]
  msgs.push({ role: "assistant", content: [call("shell", "e1", {})] })
  msgs.push({ role: "user", content: [{ type: "tool-error", toolCallId: "e1", toolName: "shell", error: "boom " + big(900) }] })
  msgs.push({ role: "assistant", content: [{ type: "text", text: "t1" }] })
  msgs.push({ role: "assistant", content: [{ type: "text", text: "t2" }] })
  eq("只带 part.error 的结果不动", decide(msgs, hotCfg({}), HOT_MK).edits.length, 0)
  eq("classify 也不认这种形状", classify({ type: "tool-error", toolCallId: "e1", error: "boom" }), null)
}
// ②（重要）工具名要从配对的 call 兜底：§五 是「一律不动」名单，拿 "" 去比名单＝写类工具与所有子代理结果
//   （子代理结果在这台机只靠 `subagent` 这个名字保护）一起静默失保。成对给一条正例，免得上一条是恒 0。
{
  const mk = (callTool, id) => {
    const msgs = [{ role: "user", content: [{ type: "text", text: "开工" }] }]
    msgs.push({ role: "assistant", content: [call(callTool, id, { path: "D:/ws/notes/" + id + ".md" })] })
    msgs.push({ role: "user", content: [{ type: "tool-result", toolCallId: id, result: { type: "text", value: big(900) } }] })
    msgs.push({ role: "assistant", content: [{ type: "text", text: "t1" }] })
    msgs.push({ role: "assistant", content: [{ type: "text", text: "t2" }] })
    return msgs
  }
  const cfg = hotCfg({})
  eq("result 不带工具名时，配对 call 是 write ⇒ 仍受保护", decide(mk("write", "w1"), cfg, HOT_MK).edits.length, 0)
  eq("同样不带名字、call 是 read ⇒ 照常裁（上一条非恒真）", decide(mk("read", "r2"), cfg, HOT_MK).edits.length, 1)
}
// ②b（Task 4 评审带的一条）保护名单要**两个名字都查**：实测 `tool-result` 部件自带 `name`，配对的 call 另带一个，
//   「result 自带优先、取不到才回退 call」的取法等于让两侧各说了算——任一侧命中 §五 就该整条不动。
{
  const mkPair = (resultName, callName, id) => {
    const msgs = [{ role: "user", content: [{ type: "text", text: "开工" }] }]
    msgs.push({ role: "assistant", content: [call(callName, id, { path: "D:/ws/notes/" + id + ".md" })] })
    msgs.push({ role: "user", content: [{ type: "tool-result", toolCallId: id, name: resultName, result: { type: "text", value: big(900) } }] })
    msgs.push({ role: "assistant", content: [{ type: "text", text: "t1" }] })
    msgs.push({ role: "assistant", content: [{ type: "text", text: "t2" }] })
    return decide(msgs, hotCfg({}), HOT_MK).edits.length
  }
  eq("result 叫 read、配对 call 叫 subagent ⇒ 不动", mkPair("read", "subagent", "p1"), 0)
  eq("反过来 result 叫 subagent、call 叫 read ⇒ 也不动", mkPair("subagent", "read", "p2"), 0)
  eq("两个名字都是 read ⇒ 照常裁（上面两条非恒真）", mkPair("read", "read", "p3"), 1)
}
// ③ 三条评审小项：skip 原因分列（一条日志行要能区分「形态不对」与「序列化炸」）、纯读硬要求、适配器宽容分支的可执行覆盖。
{
  const cyc = { self: null }
  cyc.self = cyc
  const bad = [
    { role: "user", content: [{ type: "text", text: "开工" }] },
    { role: "assistant", content: [{ type: "text", text: "a" }, cyc] },
    { role: "user", content: [{ type: "text", text: "b" }] },
  ]
  eq("序列化失败＝独立原因 unserializable", decide(bad, cfgOf({}), HOT_MK).skip, "unserializable")
  eq("形态不对仍是 shape（两条不混）", decide([{ role: "user", content: [] }], cfgOf({}), HOT_MK).skip, "shape")
}
{
  const specs = []
  for (let i = 0; i < 5; i++) specs.push({ tool: "read", id: "p" + i, value: big(900), input: { path: "D:/ws/notes/p" + i + ".md" } })
  specs.push({ tool: "bash", id: "dup1", value: big(900), input: { command: "git status" } })
  specs.push({ tool: "bash", id: "dup2", value: big(900), input: { command: "git status" } })
  const msgs = mkTurns(specs)
  const cfg = hotCfg({})
  const before = JSON.stringify(msgs)
  const d = decide(msgs, cfg, HOT_MK)
  ok("混合夹具确实产出多条编辑（否则纯读断言恒真）", d.edits.length >= 3, "edits=" + d.edits.length)
  eq("decide 纯读", JSON.stringify(msgs), before)
}
{
  // 适配器宽容分支（宿主真实键名未实测，Task 7 第 0 步前必须留着）——留着的宽容就要有一条断言跑到它，否则是测不到的死代码。
  eq("callIdOf 四种键名", [callIdOf({ toolCallId: "a" }), callIdOf({ callId: "b" }), callIdOf({ tool_use_id: "c" }), callIdOf({ id: "d" })].join(","), "a,b,c,d")
  eq("isCallPart 三种形态＋一个反例", [isCallPart({ type: "tool-call" }), isCallPart({ type: "toolCall" }), isCallPart({ type: "tool_use" }), isCallPart({ type: "tool-result" })].join(","), "true,true,true,false")
  const msgs = [{ role: "user", content: [{ type: "text", text: "开工" }] }]
  msgs.push({ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: { path: "D:/ws/notes/t.md" } }] })
  msgs.push({ role: "user", content: [{ type: "tool-result", toolCallId: "t1", result: { type: "text", value: big(900) } }] })
  msgs.push({ role: "assistant", content: [{ type: "text", text: "t2" }] })
  msgs.push({ role: "assistant", content: [{ type: "text", text: "t3" }] })
  const d = decide(msgs, hotCfg({}), HOT_MK)
  eq("tool_use 形态的 call 配得上对 ⇒ 不整轮放弃", d.skip, "")
  eq("配对成功且入参取自该 call ⇒ 该裁的照裁", d.edits.length, 1)
}

// ---- Task 4：apply 与 9.1 全矩阵 ----
// 零标记门禁（9.1 第 2 条）按**两个方向**判：① 我们自己合成的每一个 value 单独断言零标记、≤80 字；
// ② 整棵树的标记命中数在 apply 前后**不增**。不是「整棵树命中即判负」——宿主原文里本来就带 `<html>`、路径里本来就带 `@`，
// 那种写法会逼后来的维护人去改写落盘历史才让测试变绿，正撞硬要求 2。
function walkStrings(node, cb) {
  if (typeof node === "string") { cb(node); return }
  if (Array.isArray(node)) { for (const x of node) walkStrings(x, cb); return }
  if (node && typeof node === "object") { for (const k of Object.keys(node)) walkStrings(node[k], cb) }
}
function markerHits(msgs) {
  const bad = []
  walkStrings(msgs, (s) => {
    if (/@\d+@|@\w+@/.test(s)) bad.push("at-marker")
    if (/<\/?[a-z][a-z0-9-]*[\s>\/]/i.test(s) || /<dcp/.test(s)) bad.push("tag")
    if (/#\d+|recall\s*\(/.test(s)) bad.push("retrieval-handle")
  })
  return bad
}
function snapshotEdits(d) { return JSON.stringify(d.edits) }

{
  // 9.1 第 1 条：混合夹具——谁被动、谁没动、未动的逐字节相同、被动的只换了那一个字段。
  const msgs = mkTurns([
    { tool: "read", id: "s1", value: big(900), input: { path: "D:/ws/a1.md" } },
    { tool: "read", id: "s2", value: big(900), input: { path: "D:/ws/a2.md" } },
    { tool: "bash", id: "s3", value: big(200), input: { command: "git status" } },
    { tool: "write", id: "s4", value: big(900), input: { path: "D:/ws/a3.md" } },
    { tool: "read", id: "s5", value: big(900), input: { path: "D:/ws/知识库/x.md" } },
    { tool: "bash", id: "s6", value: big(900), input: { command: "git push" } },
  ])
  const snap = msgs.map((m) => JSON.stringify((m && m.content) || []))
  const d = decide(msgs, hotCfg({ keepResults: 4 }), HOT_MK)
  eq("混合夹具裁 2 条", d.edits.length, 2)
  eq("同一请求连跑两次 decide＝编辑集逐字节相同（前缀稳定的前提）", snapshotEdits(decide(msgs, hotCfg({ keepResults: 4 }), HOT_MK)), snapshotEdits(d))
  const origLen = msgs[2].content[0].result.value.length
  const hitsBefore = markerHits(msgs).length
  eq("apply 写回条数", apply(msgs, d.edits), 2)
  const changed = []
  msgs.forEach((m, i) => { if (JSON.stringify((m && m.content) || []) !== snap[i]) changed.push(i) })
  eq("只有该裁的两条内容变了", changed.join(","), "2,4")
  eq("未动部分逐字节相同（含 R0 体积门槛那条与被保护三条）", changed.length, 2)
  ok("被裁 part 的 type 不变", msgs[2].content[0].type === "tool-result")
  ok("call-id 字段原样", msgs[2].content[0].toolCallId === "s1")
  ok("写回仍是 {type:text,value:字符串}", msgs[2].content[0].result.type === "text" && typeof msgs[2].content[0].result.value === "string")
  ok("我们合成的每一条都零标记", d.edits.every((e) => !/[@<>]/.test(e.value)))
  ok("我们合成的每一条都 ≤80 字", d.edits.every((e) => e.value.length <= 80))
  ok("我们合成的每一条都不像句柄或标识符", d.edits.every((e) => !/#\d|\brecall\s*\(|@[\w.-]+@/.test(e.value)))
  eq("apply 前后整棵树标记命中数不增", markerHits(msgs).length, hitsBefore)
  eq("节省量诚实＝写回前后的真实差", origLen - msgs[2].content[0].result.value.length, d.edits[0].savedChars)
  const again = decide(msgs, hotCfg({ keepResults: 4 }), HOT_MK)
  eq("单调性：第二次零改动", again.edits.length, 0)
  // 落过笔的不再落第二遍，靠的是 R0 体积门槛（新值长度 < minCharsToTrim），不是靠年龄窗（规格 §9.1 第 3 条的幂等口径）
  const t0 = decide(msgs, hotCfg({}), HOT_MK)
  const writtenAt = new Set(d.edits.map((e) => e.messageIndex + ":" + e.partIndex))
  ok("已落笔的坐标不再出现（最紧窗不复活）", !t0.edits.some((e) => writtenAt.has(e.messageIndex + ":" + e.partIndex)), "最紧窗 edits=" + JSON.stringify(t0.edits.map((e) => e.messageIndex)))
}
{
  const tree = mkTurns([
    { tool: "read", id: "mm1", value: big(900), input: { path: "D:/ws/notes/mm1.md" } },
    { tool: "read", id: "mm2", value: big(900), input: { path: "D:/ws/notes/mm2.md" } },
    { tool: "read", id: "mm3", value: big(900), input: { path: "D:/ws/notes/mm3.md" } },
  ])
  const wide = decide(tree, hotCfg({ keepResults: 2 }), HOT_MK)
  const tight = decide(tree, hotCfg({ keepResults: 0 }), HOT_MK)
  ok("更小的保留窗只会裁更多（未落笔的树）", tight.edits.length > wide.edits.length, "wide=" + wide.edits.length + " tight=" + tight.edits.length)
}
{
  const dup = mkTurns([
    { tool: "read", id: "dg1", value: big(900), input: { path: "D:/ws/notes/dup.md" } },
    { tool: "read", id: "dg2", value: big(900), input: { path: "D:/ws/notes/dup.md" } },
  ])
  const dd = decide(dup, hotCfg({}), HOT_MK)
  ok("重复组整组在档线以下 ⇒ 两份都省、都用可重跑那句", dd.edits.length === 2 && dd.edits.every((e) => e.value.indexOf("重新执行") > 0), "edits=" + dd.edits.length)
}
{
  // 9.1 第 5 条收到写侧：三条冷输出各走哪一句——名单内工具给含「重新执行」的那句，非幂等 shell 与名单外工具名给不含的那句。
  const msgs = mkTurns([
    { tool: "read", id: "n1", value: big(900), input: { path: "D:/ws/notes/n1.md" } },
    { tool: "shell", id: "n2", value: big(900), input: { command: "git push origin main" } },
    { tool: "weird_tool", id: "n3", value: big(900), input: { q: 1 } },
  ])
  const d = decide(msgs, hotCfg({}), HOT_MK)
  const by = {}
  for (const e of d.edits) by[msgs[e.messageIndex].content[e.partIndex].toolCallId] = e.value
  eq("三条冷输出全部落笔", apply(msgs, d.edits), 3)
  ok("read（名单内）给含「重新执行」的那句", by.n1.indexOf("重新执行") > 0)
  ok("shell 的 git push 不给「重新执行」", by.n2.indexOf("重新执行") < 0)
  ok("名单外工具名不给「重新执行」", by.n3.indexOf("重新执行") < 0)
  ok("写回的就是决定的那一句（apply 不自己造句）", msgs[2].content[0].result.value === by.n1 && msgs[6].content[0].result.value === by.n3)
}
{
  // 能红探针（9.1 末条）之一：全保护夹具 ⇒ pruned=0 分支真的可达，上面「裁了几条」才不是恒真。
  const msgs = mkTurns([
    { tool: "subagent", id: "g1", value: big(900), input: { prompt: "跑一遍" } },
    { tool: "read", id: "g2", value: big(900), input: { path: "D:/ws/规范/口径.md" } },
    { tool: "edit", id: "g3", value: big(900), input: { filePath: "D:/ws/a.ts" } },
  ])
  const before = JSON.stringify(msgs)
  const d = decide(msgs, hotCfg({}), HOT_MK)
  eq("全保护夹具＝一条都不裁", d.edits.length, 0)
  eq("无编辑时 apply 返回 0", apply(msgs, d.edits), 0)
  eq("全保护夹具连字节都没变", JSON.stringify(msgs), before)
}
{
  // 能红探针（9.1 末条）之二：说明句比原文还长的输入，apply 前必须一条不裁。
  const msgs = mkTurns([{ tool: "read", id: "x", value: big(900), input: { path: "D:/ws/x.md" } }])
  const d = decide(msgs, hotCfg({ minCharsToTrim: 100000 }), HOT_MK)
  eq("体积门槛能红", d.edits.length, 0)
  const d2 = decide(msgs, { ...hotCfg({}), minCharsToTrim: 1, note: { rerun: "x".repeat(2000), plain: "x".repeat(2000) } }, HOT_MK)
  eq("比原文还长的说明句 ⇒ 不裁", d2.edits.length, 0)
}
{
  // 零标记扫描的「能红」那一半：扫描器必须数得出宿主原文里的标记，否则上面那条「不增」是恒真。
  // 带 `<html>`／`@1@` 的那条是**受保护工具**的结果、整段留着 ⇒ apply 后命中数不变，测试不要求谁去改写历史。
  const msgs = mkTurns([
    { tool: "edit", id: "h1", value: "<html> 报错见 @1@ " + big(900), input: { filePath: "D:/ws/a.md" } },
    { tool: "read", id: "h2", value: big(900), input: { path: "D:/ws/b.md" } },
  ])
  const before = markerHits(msgs).length
  ok("扫描器对宿主原文的标记数得出来", before >= 2, "before=" + before)
  const d = decide(msgs, hotCfg({}), HOT_MK)
  eq("含标记的受保护那条不动、只裁干净那条", d.edits.length, 1)
  apply(msgs, d.edits)
  eq("apply 后命中数不增（宿主原文照原样保留）", markerHits(msgs).length, before)
  ok("换进去的那一句零标记", !/[@<>]/.test(msgs[4].content[0].result.value))
  // 反向同一条判据：带标记的原文**就是**被裁那条时，命中数是减少（原文整段被我们的一句替掉）。
  // ⇒ 门禁取「不增」而不是「相等」：相等会把这种正常情形判负，下一步就逼人改历史。
  const m2 = mkTurns([{ tool: "read", id: "h3", value: "<div> @b1@ " + big(900), input: { path: "D:/ws/c.md" } }])
  const b2 = markerHits(m2).length
  ok("含标记的普通输出也数得出来", b2 >= 2, "b2=" + b2)
  const d4 = decide(m2, hotCfg({}), HOT_MK)
  apply(m2, d4.edits)
  ok("裁后命中数只减不增", markerHits(m2).length < b2, "after=" + markerHits(m2).length)
  ok("被裁那条的新值零标记", !/[@<>]/.test(m2[2].content[0].result.value))
}
{
  // 9.1 第 3 条后半：同一夹具连跑 3 轮（每轮只往历史尾部追加一条 assistant）⇒ 第一轮一次裁满档线以下的全部，
  // 其后两轮幂等（已省过的项因原文变短自然不再进候选）；未被动过的部分每轮逐字节相同——
  // 这就是「前缀逐字节稳定」在夹具里的样子。V1 那句「年龄随轮次递增、每轮只裁新超龄的」随 staleTurns 一起作废。
  const specs = []
  for (let i = 0; i < 6; i++) specs.push({ tool: "read", id: "y" + i, value: big(900), input: { path: "D:/ws/rounds/y" + i + ".md" } })
  const msgs = mkTurns(specs)
  const written = new Map()
  let prev = msgs.map((m) => JSON.stringify((m && m.content) || []))
  const perRound = []
  for (let round = 0; round < 3; round++) {
    const d = decide(msgs, hotCfg({}), HOT_MK)
    perRound.push(apply(msgs, d.edits))
    for (const e of d.edits) written.set(e.messageIndex + ":" + e.partIndex, e.value)
    const cur = msgs.map((m) => JSON.stringify((m && m.content) || []))
    const touched = new Set(d.edits.map((e) => e.messageIndex))
    const stray = []
    cur.forEach((s, i) => { if (!touched.has(i) && s !== prev[i]) stray.push(i) })
    eq("第 " + (round + 1) + " 轮：这一轮没裁的部分逐字节相同", stray.join(","), "")
    msgs.push({ role: "assistant", content: [{ type: "text", text: "轮 " + round }] })
    // 基线取「追加之后」的整棵树：下一轮要比的是同一批下标，长度差了就会把新 appended 的那条算成「被改过」。
    prev = msgs.map((m) => JSON.stringify((m && m.content) || []))
  }
  eq("三轮各裁几条＝越线那一轮一次裁满窗外全部、其后幂等（规格 §9.1 第 3 条的弱口径）", perRound.join(","), "6,0,0")
  let revived = 0
  for (const [k, v] of written) {
    const mi = Number(k.split(":")[0])
    const pi = Number(k.split(":")[1])
    if (msgs[mi].content[pi].result.value !== v) revived++
  }
  eq("已落笔的一条都没复活", revived, 0)
  eq("六条输出最终全被裁过", written.size, 6)
}
{
  // 冻结数组里元素可变（Object.isFrozen 只挡数组本身）⇒ 断言我们只写 value 一个字段
  const msgs = mkTurns([{ tool: "read", id: "f", value: big(900), input: { path: "D:/ws/f.md" } }])
  const part = msgs[2].content[0]
  part.result.extra = "keepme"
  apply(msgs, decide(msgs, hotCfg({}), HOT_MK).edits)
  eq("apply 不丢 result 上的其它字段", part.result.extra, "keepme")
  eq("apply 不增也不删 part 上的字段", Object.keys(part).sort().join(","), "result,toolCallId,toolName,type")
  eq("result 的判别字段 type 不被改写", part.result.type, "text")
}
{
  // 非目标的那一条（写侧）：手工递一条指向「非 text／非字符串」结果的编辑，apply 也必须不落笔、不计条数。
  // 判据在 apply 里**独立**成立，不靠 decide 先在前面筛掉——decide 哪天放宽，这条就当场红。
  const msgs = mkTurns([{ tool: "read", id: "w1", value: big(900), input: { path: "D:/ws/w.md" } }])
  const part = msgs[2].content[0]
  const fake = [{ messageIndex: 2, partIndex: 0, value: "替换句", rule: "R1", savedChars: 1 }]
  part.result = { type: "content", value: [{ type: "text", text: "boom" }] }
  const snapContent = JSON.stringify(part)
  eq("指向 result.type=content 的编辑＝不落笔", apply(msgs, fake), 0)
  eq("而且那个 result 一个字节没变", JSON.stringify(part), snapContent)
  part.result = { type: "text", value: 42 }
  const snapText = JSON.stringify(part)
  eq("指向 value 非字符串的编辑＝不落笔", apply(msgs, fake), 0)
  eq("同样一个字节没变", JSON.stringify(part), snapText)
  eq("decide 也不给这种结果编坐标", decide(msgs, hotCfg({}), HOT_MK).edits.length, 0)
  part.result = { type: "text", value: big(900) }
  const snapU = JSON.stringify(part)
  const gU = apply(msgs, [{ messageIndex: 2, partIndex: 0, value: undefined, rule: "R1", savedChars: 1 }])
  ok("非字符串载荷＝不落笔", gU === 0 && JSON.stringify(part) === snapU, "ret=" + gU)
  part.result = { type: "text", value: big(900) }
  const snapN = JSON.stringify(part)
  const gN = apply(msgs, [{ messageIndex: 2, partIndex: 0, value: 42, rule: "R1", savedChars: 1 }])
  ok("数字载荷同样不落笔", gN === 0 && JSON.stringify(part) === snapN, "ret=" + gN)
  const callPart = { type: "tool-call", toolCallId: "c1", toolName: "read", input: {}, result: { type: "text", value: "原文" } }
  msgs[2].content.push(callPart)
  const snapC = JSON.stringify(callPart)
  const gC = apply(msgs, [{ messageIndex: 2, partIndex: 1, value: "替换句", rule: "R1", savedChars: 1 }])
  ok("指向带 result 的 call 部件＝不落笔", gC === 0 && JSON.stringify(callPart) === snapC, "ret=" + gC)
}
{
  // apply 的入参兜底：请求体不是数组／编辑集是空或 undefined ⇒ 返回 0，绝不抛（§八 fail-open 的写侧一半）。
  eq("非数组请求体 ⇒ 0", apply(null, [{ messageIndex: 0, partIndex: 0, value: "x", rule: "R1", savedChars: 1 }]), 0)
  eq("空编辑集 ⇒ 0", apply([], []), 0)
  eq("编辑集缺失 ⇒ 0", apply([], undefined), 0)
  eq("坐标越界 ⇒ 0（宿主换形态时不会抛）", apply([{ role: "user", content: [] }], [{ messageIndex: 9, partIndex: 9, value: "x", rule: "R1", savedChars: 1 }]), 0)
}

{
  // ---- Task 5 修复轮 1／F3：嵌套 result 被冻结 ⇒ 那一条当作没落笔，同场其余照常落笔 ----
  // 判据**独立于 decide**：两条编辑是手工造的，只验 apply 的落笔与计数；冻结那条摆在前头，「一抛就放弃整轮」的写法当场红。
  const msgs = [{ role: "user", content: [{ type: "tool-result", toolCallId: "frz", toolName: "read", result: { type: "text", value: "原文一" } }] }]
  const frzPart = msgs[0].content[0]
  Object.freeze(frzPart.result)
  msgs[0].content.push({ type: "tool-result", toolCallId: "ok1", toolName: "read", result: { type: "text", value: "原文二" } })
  const snapFrz = JSON.stringify(frzPart)
  const edits = [
    { messageIndex: 0, partIndex: 0, value: "替换一", rule: "R1", savedChars: 1 },
    { messageIndex: 0, partIndex: 1, value: "替换二", rule: "R1", savedChars: 1 },
  ]
  let ret = -1
  let threw = ""
  try { ret = apply(msgs, edits) } catch (e) { threw = String((e && e.message) || e) }
  ok("冻结那条不落笔、不计进 pruned", ret === 1 && threw === "" && JSON.stringify(frzPart) === snapFrz,
    "ret=" + ret + " threw=" + threw + " 冻结那条现值=" + JSON.stringify(frzPart))
  ok("同场正常那条照常落笔", msgs[0].content[1].result.value === "替换二", "现值=" + JSON.stringify(msgs[0].content[1].result.value))
}

// ---- Task 5：假 ctx 冒烟测（把插件当纯函数跑一遍，验证「加载即接线」与 fail-open）----
// 相对说明符在 ESM 里按本模块解析 ⇒ 直接 await import("./index.ts")，不必拼 pathToFileURL；
// 本机 runtime/node 实测 v22.22.2 默认就能剥 .ts 类型（规格 §9.1 的更正条目），命令里不需要带任何实验开关。
import fsPromises from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath, pathToFileURL } from "node:url"
// 端到端夹具必须用**窗口表内**的模型键（裁定 R3）：表外的键整轮 nowindow ⇒ 「真裁到」那几条会静默变成恒假。
// 键从「这一轮 hook 实际会读到的那份配置」里取第一个 ⇒ 正本换窗口号不用回来改测试；modelKeyOf 再拼回同一个键。
const PLUGIN_DIR_E2E = path.dirname(fileURLToPath(import.meta.url))
const firstWindowKey = (cfg) => Object.keys((cfg && cfg.modelWindows) || {})[0] || ""
const modelOfKey = (k) => { const i = k.indexOf("/"); return i > 0 ? { providerID: k.slice(0, i), id: k.slice(i + 1) } : {} }
const SMOKE_MK = firstWindowKey(parseConfig(readFileSync(path.join(PLUGIN_DIR_E2E, "context-trim.jsonc"), "utf8")))
const SMOKE_MODEL = modelOfKey(SMOKE_MK)
// 端到端夹具的轮数：正本最小窗口 256,000 token × charsPerToken ＝ 665,600 字符 ⇒ 水位 532,480；
// 而跳一档要 N ≥ keepResults＋stepResults ＝ 28 条 ⇒ 30 轮（每轮 30,000 字符）是**既越线又跳档**的最轻形状（实测见 measure-task2.mjs）。
const smokeSpecs = (pfx, n) => {
  const s = []
  for (let i = 1; i <= (n || 30); i++) s.push({ tool: "read", id: pfx + i, value: big(30000), input: { path: "D:/ws/notes/" + pfx + i + ".md" } })
  return s
}
{
  const def = (await import("./index.ts")).default
  ok("导出是 {id, setup} 形态", !!def && def.id === "context-trim" && typeof def.setup === "function")

  const hooks = {}
  // 假 ctx 的项目目录用假根 D:/WS，不写本工作空间的真根字面量：check_hardcoded_root.js 的 HARD 范围含
  // ^publish-pipeline/，插件目录里出现真根＝selfcheck「1p」判负；这里要的语义只是「一个不在 disabledFor
  // 前缀下的项目目录」。
  const ctx = { location: { directory: "D:/WS" }, session: { hook: async (kind, fn) => { hooks[kind] = fn } } }
  await def.setup(ctx)
  ok("注册了 context 钩子", typeof hooks["context"] === "function")
  ok("正本窗口表非空（端到端夹具的模型键从这儿取）", !!SMOKE_MK, "取到的键=" + JSON.stringify(SMOKE_MK))

  const msgs = mkTurns(smokeSpecs("k"))
  await hooks["context"]({ sessionID: "ses_smoke", model: SMOKE_MODEL, messages: msgs })
  const pruned = msgs.filter((m) => Array.isArray(m.content) && m.content.some((p) => p.result && /已在发送前省略/.test(String(p.result.value)))).length
  ok("假 ctx 下真裁到了（pruned>0）", pruned > 0)

  // fail-open：ctx.session 不存在时 setup 不得抛
  let threw = ""
  try { await def.setup({ location: { directory: "D:/ws" } }) } catch (e) { threw = String(e && e.message || e) }
  eq("缺 ctx.session 也不抛（fail-open）", threw, "")
  // 副本机豁免
  const ctx2 = { location: { directory: "D:\\PublishHub\\x" }, session: { hook: async (k, fn) => { hooks[k + "2"] = fn } } }
  await def.setup(ctx2)
  const untouched = mkTurns([{ tool: "read", id: "p", value: big(30000), input: { path: "D:/ws/a.md" } }])
  const json = JSON.stringify(untouched)
  await hooks["context2"]({ sessionID: "ses_copy", model: SMOKE_MODEL, messages: untouched })
  eq("disabledFor 命中 ⇒ 逐字节不动", JSON.stringify(untouched), json)
  // 上面那条夹具本身压根不会被裁（一轮，够不到水位也够不到档线）⇒ 它只验「不炸」，验不到「豁免这道闸真的在起作用」。
  // 同一条越线夹具（不豁免时必裁，pruned>0 那条已证）走豁免 ctx 才见得出差别：判据落在 disabledFor 上，不是落在阈值上。
  const gated = mkTurns(smokeSpecs("g"))
  const gatedJson = JSON.stringify(gated)
  await hooks["context2"]({ sessionID: "ses_copy2", model: SMOKE_MODEL, messages: gated })
  eq("disabledFor 命中 ⇒ 越线夹具也整轮不动（上一条非恒真）", JSON.stringify(gated), gatedJson)

  // 配置正本的两条形态断言（BOM 与坏 JSONC 都是**不报错的失败**：parseConfig 一抛，接线层就沿用上一次读到的好配置、
  // 首次就读不到才用 DEFAULTS——界面与日志一切正常、只有一行日志里的 cfg= 变了，运营改的那些数字不生效）。
  const cfgSrc = await fsPromises.readFile(new URL("./context-trim.jsonc", import.meta.url), "utf8")
  ok("配置正本首字符不是 U+FEFF（Windows 编辑器一保存就带 BOM ⇒ 改动静默不生效）", cfgSrc[0] !== "\uFEFF", "首字符码位=" + cfgSrc.charCodeAt(0).toString(16))
  let cfgParseErr = ""
  try { parseConfig(cfgSrc) } catch (e) { cfgParseErr = String((e && e.message) || e) }
  eq("配置正本 parseConfig 收得下（尾逗号也算收不下）", cfgParseErr, "")
}
// ---- Task 5 修复轮 1／F4：日志契约第一次有断言在看 ----
// 收集器同时接管 console.log 与 console.error：合同说的是「一次调用恰好一行」，不管它从哪个通道出来。
// 用完必须立即还原——harness 的 ok() 走 console.log，被吞掉就成了不报错的失败。
async function captureTrimLogs(fn) {
  const got = []
  const origLog = console.log
  const origErr = console.error
  const sink = (...args) => { got.push(args.map((a) => String(a)).join(" ")) }
  console.log = sink
  console.error = sink
  let threw = ""
  try { await fn() } catch (e) { threw = String((e && e.message) || e) }
  finally { console.log = origLog; console.error = origErr }
  return { lines: got.filter((l) => l.startsWith("[context-trim] ")), threw }
}

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const sha256Of = (buf) => crypto.createHash("sha256").update(buf).digest("hex")
const fieldOf = (line, key) => {
  const i = line.indexOf(key)
  if (i < 0) return ""
  const j = line.indexOf(" ", i + key.length)
  return j < 0 ? line.slice(i + key.length) : line.slice(i + key.length, j)
}
const prunedCount = (msgs) => msgs.filter((m) => Array.isArray(m.content) && m.content.some((p) => p && p.result && /已在发送前省略/.test(String(p.result.value)))).length
const valueHit = (msgs, needle) => msgs.some((m) => Array.isArray(m.content) && m.content.some((p) => p && p.result && String(p.result.value).indexOf(needle) >= 0))
{
  const def = (await import("./index.ts")).default
  const hooks4 = {}
  const ctx4 = { location: { directory: "D:/WS" }, session: { hook: async (kind, fn) => { hooks4[kind] = fn } } }
  const specs = []
  for (let i = 1; i <= 10; i++) specs.push({ tool: "read", id: "L" + i, value: big(30000), input: { path: "D:/ws/notes/L" + i + ".md" } })
  const cap = await captureTrimLogs(async () => {
    await def.setup(ctx4)
    await hooks4["context"]({ sessionID: "ses_log_ok", model: SMOKE_MODEL, messages: mkTurns(specs) })
  })
  eq("一次调用恰好一行", cap.lines.length, 1)
  const line = cap.lines[0] || ""
  const keys = ["session=", "pruned=", "saved_chars=", "turns=", "skipped=", "model=", "cfg="]
  const pos = keys.map((k) => line.indexOf(k))
  ok("字段齐且顺序照契约", pos.every((p, i) => p >= 0 && (i === 0 || p > pos[i - 1])), "行=" + line + " 位置=" + JSON.stringify(pos))
  eq("配置读成功那轮 cfg=ok", fieldOf(line, "cfg="), "ok")
  // 裁定 R3：decide 多了第三个入参，调用点漏了它 ⇒ 每轮 modelKey 是 undefined ⇒ 整轮 nowindow ⇒
  // 线上一看就是「插件挂着但什么都不做」。这两格把方向钉死（表内的键不给 nowindow、缺 model 必给 nowindow）。
  eq("窗口表内的模型 ⇒ 端到端 skipped=- 而不是 nowindow（接线点带着第三个实参）", fieldOf(line, "skipped="), "-")
  const capNoModel = await captureTrimLogs(async () => {
    await hooks4["context"]({ sessionID: "ses_no_model", messages: mkTurns(specs) })
  })
  const nmLine = capNoModel.lines[0] || ""
  ok("event.model 缺失 ⇒ 端到端恰好一行且 skipped=nowindow、pruned=0",
     capNoModel.lines.length === 1 && fieldOf(nmLine, "skipped=") === "nowindow" && fieldOf(nmLine, "pruned=") === "0",
     "行数=" + capNoModel.lines.length + " 行=" + JSON.stringify(nmLine.slice(0, 130)))

  const boom = "甲".repeat(500) + "\n" + "乙".repeat(500)
  const capErr = await captureTrimLogs(async () => {
    await hooks4["context"]({
      sessionID: "ses_log_err",
      model: { providerID: "opencode", id: "mimo" },
      get messages() { throw new Error(boom) },
    })
  })
  ok("异常折进同一行", capErr.lines.length === 1 && (capErr.lines[0] || "").indexOf("skipped=error:") >= 0,
    "行数=" + capErr.lines.length + " 行=" + JSON.stringify(capErr.lines.map((l) => l.slice(0, 90))))
  const segOf = (l) => (/skipped=error:([^\s]*)/.exec(l) || [])[1] || ""
  const errLine = capErr.lines[0] || ""
  const seg = segOf(errLine)
  const capErr2 = await captureTrimLogs(async () => {
    await hooks4["context"]({
      sessionID: "ses_log_err2",
      model: { providerID: "opencode", id: "mimo" },
      get messages() { throw new Error("甲".repeat(20) + "\n" + "乙".repeat(500)) },
    })
  })
  const line2 = capErr2.lines[0] || ""
  const seg2 = segOf(line2)
  // 两条夹具各钉一半：500 字首行钉「截断」（不 slice 就漏 500 字），短首行＋长第二行钉「取首行」（不 split 就把第二行带进日志）。
  ok("错误文本被截断", errLine.indexOf("\n") < 0 && seg.length === 160 && errLine.indexOf("乙") < 0 && capErr.lines.length === 1 &&
    line2.indexOf("\n") < 0 && seg2.length === 20 && seg2 === "甲".repeat(20) && line2.indexOf("乙") < 0 && capErr2.lines.length === 1,
    "长首行：段长=" + seg.length + " 夹带第二行=" + (errLine.indexOf("乙") >= 0) + " 行内含换行=" + (errLine.indexOf("\n") >= 0) + " 行数=" + capErr.lines.length +
    " ｜短首行：段长=" + seg2.length + " 行内含换行=" + (line2.indexOf("\n") >= 0) + " 行数=" + capErr2.lines.length)
}
{
  // ---- Task 5 修复轮 1／F2：注册这一步自己 reject 时 setup 不得抛，且这一轮只出一行 ----
  const def = (await import("./index.ts")).default
  const capReg = await captureTrimLogs(async () => {
    await def.setup({ location: { directory: "D:/WS" }, session: { hook: async () => Promise.reject(new Error("boom")) } })
  })
  ok("钩子注册 reject ⇒ setup 不抛", capReg.threw === "" && capReg.lines.length === 1,
    "抛了=" + capReg.threw + " 行数=" + capReg.lines.length + " 行=" + JSON.stringify(capReg.lines.map((l) => l.slice(0, 90))))
}
{
  // ---- Task 6 Step 1c：nolocation 的端到端用例。README §四 声称 `disabledFor`／`nolocation`／`error:` 是「经 index.ts 端到端走到」的三个，
  // 之前套件只在 shouldRunFor() 层断言 nolocation，没有任何一次 hook 调用打出过 skipped=nolocation——声称是真的、证据此前是缺的。
  // 这条同时钉住豁免闸的方向（假 ctx 不带 location ⇒ 整轮不动）：若哪天「认不出目录」被改回 run:true，
  // 下面三条一起红（skipped= 的词变了、pruned 变非 0、越线夹具真被裁），这正是要能被红的那个方向。
  const def = (await import("./index.ts")).default
  const hooksNl = {}
  const ctxNl = { session: { hook: async (k, fn) => { hooksNl[k] = fn } } }
  const mNl = mkTurns(smokeSpecs("N"))
  const nlJson = JSON.stringify(mNl)
  const capNl = await captureTrimLogs(async () => {
    await def.setup(ctxNl)
    await hooksNl["context"]({ sessionID: "ses_nolocation_e2e", model: SMOKE_MODEL, messages: mNl })
  })
  const nlLine = capNl.lines[0] || ""
  ok("nolocation 端到端：恰好一行且 skipped=nolocation", capNl.lines.length === 1 && fieldOf(nlLine, "skipped=") === "nolocation",
    "行数=" + capNl.lines.length + " 行=" + JSON.stringify(nlLine.slice(0, 130)))
  eq("nolocation 端到端：pruned=0", fieldOf(nlLine, "pruned="), "0")
  // 同一形状（30 轮越线）的不豁免夹具在 pruned>0 那条里必裁一整档 ⇒ 「逐字节不动」不是「压根没东西可裁」的恒真。
  eq("nolocation 端到端：越线夹具逐字节未动", JSON.stringify(mNl), nlJson)
}
{
  // ---- Task 5 修复轮 2／R2.1＋R2.2：动态证明改走临时副本（tracked 正本全程只读），配置状态折进契约行的 cfg= 字段 ----
  // 副本读的是它自己那份 context-trim.jsonc（index.ts 的 CFG_FILE 由 import.meta.url 反推），
  // 「配置真的被读了」这件事因此在离线就证得动、且测试全程不写 tracked 文件——写 tracked 文件会开出一个静默回写的窗口。
  const masterCfg = path.join(PLUGIN_DIR, "context-trim.jsonc")
  const shaMaster = sha256Of(await fsPromises.readFile(masterCfg))
  const TOKEN = "REDACTED"
  const pFixture = () => mkTurns(smokeSpecs("P"))
  const probeDirName = (tag) => path.join(WS_ROOT, "临时文件", "_ctprobe-" + process.pid + "-" + Date.now() + "-" + tag)
  // 期望条数**不写死数字**：拿同一份配置离线跑一遍 decide() 当镜像（裁定 R1 要求这组重新基线到仍活着的旋钮上，
  // 而正本那些数还会被 §9.2 第 5 步复测改——写死的数必然漂，镜像值不会）。
  let mutatedCount = -1   // dirA 里赋值、dirB 的「cfg= 三态分得开」也要读 ⇒ 必须是块作用域而不是 try 内
  const mirrorCount = (cfgText) => {
    const cfg = parseConfig(cfgText)
    const msgs = pFixture()
    return decide(msgs, cfg, firstWindowKey(cfg)).edits.length
  }

  let dirA = ""
  let errA = ""
  try {
    dirA = probeDirName("cfg")
    await fsPromises.mkdir(dirA, { recursive: true })
    for (const f of ["index.ts", "trim.ts", "context-trim.jsonc"]) await fsPromises.copyFile(path.join(PLUGIN_DIR, f), path.join(dirA, f))
    const copyCfg = path.join(dirA, "context-trim.jsonc")
    eq("副本配置 sha256＝正本（否则测的是一份陈旧副本）", sha256Of(await fsPromises.readFile(copyCfg)), shaMaster)
    ok("正本里没有探针 token（脏正本会把下面那条 token 断言变成同义反复）",
      (await fsPromises.readFile(masterCfg, "utf8")).indexOf(TOKEN) < 0, "正本里已有 " + TOKEN)
    const def = (await import(pathToFileURL(path.join(dirA, "index.ts")).href)).default
    const hooks = {}
    await def.setup({ location: { directory: "D:/WS" }, session: { hook: async (k, fn) => { hooks[k] = fn } } })

    const baseCfgText = await fsPromises.readFile(copyCfg, "utf8")
    const baseCount = mirrorCount(baseCfgText)
    ok("端到端夹具在副本配置下确实越线并跳档（否则下面三条都成了恒假）", baseCount > 0, "镜像条数=" + baseCount)
    const m0 = pFixture()
    const cap0 = await captureTrimLogs(async () => { await hooks["context"]({ sessionID: "ses_probe_base", model: SMOKE_MODEL, messages: m0 }) })
    eq("副本未改时恰好一行", cap0.lines.length, 1)
    eq("副本读到自己的配置 ⇒ cfg=ok", fieldOf(cap0.lines[0] || "", "cfg="), "ok")
    eq("副本吃它自己那份配置（条数＝拿同一份配置离线跑 decide 的镜像值）", prunedCount(m0), baseCount)

    const mutated = baseCfgText
      .replace('"stepResults": 8', '"stepResults": 1')
      .replace(/"rerun":\s*"[^"]*"/, `"rerun": "（较早的 {tool} 输出已在发送前省略，${TOKEN}。）"`)
    ok("副本配置两处锚点都动到了（锚点漂了下面两条就恒假）",
      mutated.indexOf('"stepResults": 1') >= 0 && mutated.indexOf(TOKEN) >= 0,
      "副本里 stepResults 行=" + JSON.stringify((mutated.match(/"stepResults":[^\n]*/) || ["(找不到)"])[0]))
    mutatedCount = mirrorCount(mutated)
    ok("改副本 stepResults ⇒ 镜像条数真的跟着变（名单一变结果就变；不变就说明这格压根没在算）",
      mutatedCount !== baseCount, "基线=" + baseCount + " 改后=" + mutatedCount)
    await fsPromises.writeFile(copyCfg, mutated)
    // mtimeMs 与上一次 stat 相同的话 loadCfg 会跳过重读 ⇒ 把 mtime 钉成整值秒的未来时刻，这条红就不看运气了
    const t1 = Math.floor(Date.now() / 1000) + 60
    await fsPromises.utimes(copyCfg, t1, t1)
    const m1 = pFixture()
    const cap1 = await captureTrimLogs(async () => { await hooks["context"]({ sessionID: "ses_probe_mutated", model: SMOKE_MODEL, messages: m1 }) })
    eq("改副本配置后仍恰好一行", cap1.lines.length, 1)
    eq("改副本 stepResults ⇒ 写进请求的条数跟着变（＝改后那份配置的镜像值）", prunedCount(m1), mutatedCount)
    ok("改副本 note ⇒ 写进请求体的是副本那一句（真读了那份文件，正本一个字节没动）", valueHit(m1, TOKEN))

    await fsPromises.writeFile(copyCfg, '{"stepResults":')
    const t2 = Math.floor(Date.now() / 1000) + 120
    await fsPromises.utimes(copyCfg, t2, t2)
    const m2 = pFixture()
    const cap2 = await captureTrimLogs(async () => { await hooks["context"]({ sessionID: "ses_probe_broken", model: SMOKE_MODEL, messages: m2 }) })
    ok("配置不可读 ⇒ 恰好一行且 cfg=lastgood",
      cap2.lines.length === 1 && fieldOf(cap2.lines[0] || "", "cfg=") === "lastgood",
      "行数=" + cap2.lines.length + " cfg=" + fieldOf(cap2.lines[0] || "", "cfg=") + " 行=" + JSON.stringify(cap2.lines.map((l) => l.slice(0, 130))))
    eq("配置不可读时裁剪行为沿用上一次的好配置（条数＝改过那份的镜像、不是 DEFAULTS 的）", prunedCount(m2), mutatedCount)
    ok("沿用那份配置连说明句也是上一次读到的（不是 DEFAULTS 的原句）", valueHit(m2, TOKEN))
    eq("副本跑测全程配置正本逐字节未变", sha256Of(await fsPromises.readFile(masterCfg)), shaMaster)
  } catch (e) {
    errA = String((e && e.message) || e)
  }
  ok("副本探针（带配置那份）整块没抛异常", errA === "", "探针异常=" + errA)
  if (dirA) {
    try { await fsPromises.rm(dirA, { recursive: true, force: true }) } catch (e) {}
    ok("副本探针目录已删净（cfg）", existsSync(dirA) === false, "还在=" + dirA)
  }

  let dirB = ""
  let errB = ""
  try {
    dirB = probeDirName("nocfg")
    await fsPromises.mkdir(dirB, { recursive: true })
    for (const f of ["index.ts", "trim.ts"]) await fsPromises.copyFile(path.join(PLUGIN_DIR, f), path.join(dirB, f))
    ok("这一份副本压根没有配置文件（测的才是「首次就读不到」）", existsSync(path.join(dirB, "context-trim.jsonc")) === false)
    const defB = (await import(pathToFileURL(path.join(dirB, "index.ts")).href)).default
    const hooksB = {}
    await defB.setup({ location: { directory: "D:/WS" }, session: { hook: async (k, fn) => { hooksB[k] = fn } } })
    const defaultCount = mirrorCount(JSON.stringify(DEFAULTS))
    const m3 = pFixture()
    const cap3 = await captureTrimLogs(async () => { await hooksB["context"]({ sessionID: "ses_probe_default", model: SMOKE_MODEL, messages: m3 }) })
    ok("首次就读不到 ⇒ cfg=default 且恰好一行",
      cap3.lines.length === 1 && fieldOf(cap3.lines[0] || "", "cfg=") === "default",
      "行数=" + cap3.lines.length + " cfg=" + fieldOf(cap3.lines[0] || "", "cfg="))
    eq("没有配置文件时行为＝DEFAULTS（条数＝DEFAULTS 的镜像值）", prunedCount(m3), defaultCount)
    // cfg= 的三个状态必须给得出**不同的观测量**，否则「沿用上一次的好配置」这一档根本没被验到（lastgood 与 default 长得一样＝恒真）。
    ok("DEFAULTS 与改过那份给出不同条数（cfg= 三态的观测量真分得开）",
      defaultCount !== mutatedCount, "default=" + defaultCount + " lastgood=" + mutatedCount)
    eq("这一份同样没碰正本", sha256Of(await fsPromises.readFile(masterCfg)), shaMaster)
  } catch (e) {
    errB = String((e && e.message) || e)
  }
  ok("副本探针（没有配置那份）整块没抛异常", errB === "", "探针异常=" + errB)
  if (dirB) {
    try { await fsPromises.rm(dirB, { recursive: true, force: true }) } catch (e) {}
    ok("副本探针目录已删净（nocfg）", existsSync(dirB) === false, "还在=" + dirB)
  }
}

// ---- V2 配置层（实施计划 V2 · Task 1；判据来历＝规格 §四 R4 与 §七 键表）----
// `windowCharsOf` 是本任务新导出的函数，这里用**命名空间取法**、不往文件头的 import 列表加名字：
// 具名导出不存在时 ESM 在**链接期**就整套件报错退出，Step 2 要的是「红的是哪几条」，红得能读才算 TDD。
const TRIM_NS = await import("./trim.ts")
const windowCharsOf = typeof TRIM_NS.windowCharsOf === "function" ? TRIM_NS.windowCharsOf : () => "（windowCharsOf 还没导出）"
const CFG_PATH = path.join(PLUGIN_DIR, "context-trim.jsonc")
const V2_KEYS = ["watermarkPct", "targetPct", "stepResults", "keepResults", "charsPerToken", "modelWindows", "dryRun"]
const cfgRawText = readFileSync(CFG_PATH, "utf8")
// 正本坏掉要给**可读的 FAIL 行**，不是让模块级 JSON.parse 抛出去把整套件崩掉（Task 1 评审遗留②／裁定 R7）。
// 下面用 cfgRaw 的格子都带 !!cfgRaw 兜底：正本解析失败时各红一行，而不是「什么都没跑到就退 0/崩」。
let cfgRaw = null
let cfgRawErr = ""
try { cfgRaw = JSON.parse(stripComments(cfgRawText)) } catch (e) { cfgRawErr = String((e && e.message) || e) }
ok("配置正本 stripComments＋JSON.parse 收得下（坏正本的报告＝这行 FAIL，不是整套崩）", cfgRawErr === "", cfgRawErr)

// Task 1 的裁定 R1 是「纯 additive」；Task 2（本批）换成 R4 档线的同批把 `staleTurns` 删干净：
// Config 字段／DEFAULTS／parseConfig 的已知键／配置正本／README 五处，另加 decide() 的年龄表。
// 这两条钉的是**删净**这件事：留一个残键＝README 与正本各摆一份没人消费的数字，而死旋钮守卫只比
// 「正本有、DEFAULTS 无」——两边都在就全绿，所以只能由测试来钉。
eq("staleTurns 不再在 DEFAULTS（Task 2 与 R4 换档同批删，裁定 R1）", Object.prototype.hasOwnProperty.call(DEFAULTS, "staleTurns"), false)
eq("staleTurns 也不再是 parseConfig 的已知键（正本漏删那一行就成静默死旋钮）", parseConfig('{"staleTurns":1}').staleTurns, undefined)
ok("配置正本不再写 staleTurns（五处落点里的正本这一处）", cfgRawText.indexOf("staleTurns") < 0, "还写着＝" + (cfgRawText.match(/[^\n]*staleTurns[^\n]*/) || [""])[0])
eq("V2 默认值：开关与门槛", [DEFAULTS.dryRun, DEFAULTS.minRequestChars, DEFAULTS.minCharsToTrim].join(","), "false,24000,800")
eq("V2 默认值：水位/目标/步长/保留窗/换算",
   [DEFAULTS.watermarkPct, DEFAULTS.targetPct, DEFAULTS.stepResults, DEFAULTS.keepResults, DEFAULTS.charsPerToken].join(","),
   "0.8,0.6,8,20,2.6")
eq("DEFAULTS.modelWindows 非空且全为正数",
   Object.keys(DEFAULTS.modelWindows || {}).length > 0 && Object.values(DEFAULTS.modelWindows || {}).every((x) => typeof x === "number" && x > 0), true)
eq("DEFAULTS.modelWindows 键＝<providerID>/<modelID> 形状（Task 2 的查表键靠它）",
   Object.keys(DEFAULTS.modelWindows || {}).length > 0 &&
   Object.keys(DEFAULTS.modelWindows).every((k) => { const i = k.indexOf("/"); return i > 0 && i < k.length - 1 }), true)
eq("windowCharsOf 认不出模型 ⇒ 0", windowCharsOf(Object.assign({}, DEFAULTS), "nope/nope"), 0)
eq("windowCharsOf 认得出 ⇒ tokens×charsPerToken",
   windowCharsOf(Object.assign({}, DEFAULTS, { charsPerToken: 2.5, modelWindows: { "p/m": 100000 } }), "p/m"), 250000)
throws("watermarkPct=0 ⇒ 抛（越界比例不许静默收下）", () => parseConfig('{"watermarkPct":0}'))
throws("watermarkPct=1.5 ⇒ 抛", () => parseConfig('{"watermarkPct":1.5}'))
throws("targetPct=0 ⇒ 抛（与 watermarkPct 同一把尺，区间 (0,1]）", () => parseConfig('{"targetPct":0}'))
eq("watermarkPct=1 照常收下（上面两条不是把整个上界也判死）", parseConfig('{"watermarkPct":1}').watermarkPct, 1)
throws("stepResults=0 ⇒ 抛（0 会让档线永远不动）", () => parseConfig('{"stepResults":0}'))
eq("stepResults=1 照常收下（下界是 1、含 1）", parseConfig('{"stepResults":1}').stepResults, 1)
throws("modelWindows 写成数组 ⇒ 抛", () => parseConfig('{"modelWindows":[1,2]}'))
throws("modelWindows 值非数字 ⇒ 抛", () => parseConfig('{"modelWindows":{"p/m":"big"}}'))
throws("modelWindows 值 0 ⇒ 抛（0 与「查不到窗口」在日志里会分不开）", () => parseConfig('{"modelWindows":{"p/m":0}}'))
eq("dryRun 类型错 ⇒ 走布尔分支抛", (() => { try { parseConfig('{"dryRun":"yes"}'); return "没抛" } catch { return "抛" } })(), "抛")
eq("modelWindows 是整体替换、不是追加（正本写了就得列全本机在用的号）",
   Object.keys(parseConfig('{"modelWindows":{"p/m":100000}}').modelWindows || {}).join(","), "p/m")
// 旧写法只断言「k in parseConfig(正本)」——parseConfig 从 DEFAULTS 深拷贝起底，正本漏写也会从默认值里长出来，
// 那条近乎不可失败。现在把结果侧逐字比到正本本体：漏写／被静默丢掉／被改写都当场红。
const cfgParsedMaster = (() => { try { return parseConfig(cfgRawText) } catch (e) { return null } })()
eq("正本七个 V2 键的值逐字进得了运行时（结果侧真的读正本，不再是 DEFAULTS 深拷贝下的恒真）",
   !!cfgRaw && !!cfgParsedMaster && V2_KEYS.every((k) => JSON.stringify(cfgParsedMaster[k]) === JSON.stringify(cfgRaw[k])), true)
eq("正本逐字写了七个 V2 键（上一条只看合并后的对象、这一条才看正本本体）",
   !!cfgRaw && V2_KEYS.every((k) => Object.prototype.hasOwnProperty.call(cfgRaw, k)), true)
// 规格 §9.1 第 11 条：旧文案不许还留在 DEFAULTS 或正本里（差集断言，不是「看着新的就行」）。
const OLD_NOTE = "内容与本会话后续结论无关"
eq("DEFAULTS 两句已不含旧文案", [DEFAULTS.note.rerun, DEFAULTS.note.plain].every((x) => x.indexOf(OLD_NOTE) < 0), true)
eq("正本两句已不含旧文案", cfgRawText.indexOf(OLD_NOTE) < 0, true)
eq("新两句各自 ≤80 字、不含 < >",
   [DEFAULTS.note.rerun, DEFAULTS.note.plain].every((x) => [...x].length <= 80 && !/[@<>]/.test(x)), true)

// ---- R4 水位＋量化档线（实施计划 V2 · Task 2；判据正本＝规格 §四 R4、§五 保留窗折进档线、§9.1 第 3/8/9 条）----
{
  const WIN = 100000                                        // token；配 charsPerToken=2.5 ⇒ 窗口 250,000 字符
  const MK = "p/m"                                          // 夹具自己的模型键（与正本那张表无关，改正本窗口表不影响这组）
  const cfg4 = (over) => cfgOf(Object.assign({ charsPerToken: 2.5, modelWindows: { [MK]: WIN } }, over || {}))
  const hot = (over) => cfg4(Object.assign({ modelWindows: { [MK]: 4 } }, over || {}))   // 窗口 10 字符 ⇒ 水位/目标线必然越过，单独钉档线以外的事
  // 体量实测（临时文件/sdd-context-trim-v2/measure-task2.mjs）：每轮均摊 30,250 字符 ⇒ 6 轮 181,618 < 水位 200,000、
  // 7 轮 211,868 越线。简报那句「180k/210k」的边界在这儿逐字坐实——JSON.stringify 带结构开销，别按 30,000 整除心算（裁定 R10）。
  const many = (n, pfx, size) => {
    const ms = []
    for (let i = 0; i < n; i++) ms.push(...turn("read", pfx + i, big(size || 30000), { path: "D:/ws/notes/" + pfx + i + ".md" }))
    return ms
  }
  const shortTurns = (n, pfx) => {
    const ms = []
    for (let i = 0; i < n; i++) ms.push(...turn("read", pfx + i, "太短不值得裁", { path: "D:/ws/notes/" + pfx + i + ".md" }))
    return ms
  }
  const idxOf = (d) => d.edits.map((e) => [e.messageIndex, e.partIndex])

  eq("夹具自证：6 轮不过线、7 轮越线（水位算数的分母与分子都得钉住）",
     [JSON.stringify(many(6, "a")).length < 250000 * 0.8, JSON.stringify(many(7, "a")).length >= 250000 * 0.8].join("|"), "true|true")

  eq("低于水位 ⇒ 一条不裁", decide(many(6, "a"), cfg4({}), MK).edits.length, 0)
  eq("低于水位 ⇒ skip 仍是空串（不是错误词）且 cut=0",
     (() => { const d = decide(many(6, "a"), cfg4({}), MK); return d.skip + "|" + d.cut })(), "|0")
  const d7 = decide(many(7, "a"), cfg4({ keepResults: 2, stepResults: 2 }), MK)
  eq("越过水位 ⇒ 出手且 cut≥1", d7.edits.length > 0 && d7.cut >= 1, true)
  eq("出手即整档：省略条数＝cut×stepResults（不许退回每轮裁一条，规格 §9.1 第 8 条中格）", d7.edits.length, d7.cut * 2)
  const dBand = decide(many(7, "a"), cfg4({ keepResults: 0, stepResults: 4 }), MK)
  eq("跨档之间省略集不变（同一份配置，加 1 条未满下一档）",
     JSON.stringify(idxOf(decide(many(7, "a").concat(turn("read", "x", big(30000), { path: "D:/ws/notes/x.md" })), cfg4({ keepResults: 0, stepResults: 4 }), MK))),
     JSON.stringify(idxOf(dBand)))
  eq("跨档那一轮：cut×stepResults＝省略条数（下一档没被触发就不许多动一条）", [dBand.cut, dBand.edits.length].join("|"), "1|4")
  eq("跨档前缀逐字节相同（两轮各自落笔后，到档线为止的序列化前缀一字不差＝规格 §9.1 第 8 条第一格）",
     (() => {
       const t1 = JSON.parse(JSON.stringify(many(7, "a")))
       const t2 = JSON.parse(JSON.stringify(many(7, "a").concat(turn("read", "x", big(30000), { path: "D:/ws/notes/x.md" }))))
       const e2 = decide(t2, cfg4({ keepResults: 0, stepResults: 4 }), MK).edits
       apply(t1, dBand.edits); apply(t2, e2)
       const k = dBand.edits.length ? dBand.edits[dBand.edits.length - 1].messageIndex : 0
       return JSON.stringify(t1.slice(0, k + 1)) === JSON.stringify(t2.slice(0, k + 1))
     })(), true)
  eq("档线单调（历史追加后省略集只增、旧的是子集）",
     (() => {
       const a = decide(many(7, "a"), cfg4({ keepResults: 2, stepResults: 1 }), MK).edits.map((e) => e.messageIndex)
       const b = decide(many(16, "a"), cfg4({ keepResults: 2, stepResults: 1 }), MK).edits.map((e) => e.messageIndex)
       return b.length >= a.length && a.every((x) => b.indexOf(x) >= 0)
     })(), true)
  eq("保留窗盖住全部 ⇒ 一条不裁", decide(many(16, "a"), cfg4({ keepResults: 200 }), MK).edits.length, 0)
  eq("保留窗对照：缩到 2 立刻大量出手（证明它真在算）",
     decide(many(16, "a"), cfg4({ keepResults: 2, stepResults: 1 }), MK).edits.length > 10, true)
  eq("认不出窗口 ⇒ nowindow 且零编辑",
     (() => { const d = decide(many(16, "a"), cfg4({}), "no/such"); return d.skip + "|" + d.edits.length })(), "nowindow|0")
  eq("窗口对照：把同一个模型键补进表里 ⇒ 同一夹具立刻出手（上一条不是恒真）",
     (() => { const d = decide(many(16, "a"), cfg4({ keepResults: 2, stepResults: 1, modelWindows: { "no/such": WIN } }), "no/such"); return d.skip + "|" + (d.edits.length > 0) })(), "|true")
  const dMax = decide(many(16, "a"), cfg4({ targetPct: 0.01, keepResults: 2, stepResults: 1 }), MK)
  eq("压不回目标线 ⇒ 取 k_max（越过水位就是真压力，能省多少省多少）",
     [dMax.cut, dMax.edits.length].join("|"), "14|14")
  eq("不省就不动：短输出（< minCharsToTrim）绝不进编辑",
     (() => { const d = decide(many(12, "a").concat(shortTurns(20, "s")), cfg4({ keepResults: 0, stepResults: 1 }), MK)
              return d.edits.length > 0 && d.edits.every((e) => e.savedChars > 0) })(), true)
  eq("只有短输出时 ⇒ 一条不裁（不因为过了水位就硬裁）", decide(shortTurns(40, "s"), hot({ keepResults: 0, stepResults: 1 }), MK).edits.length, 0)
  eq("对照：只有短输出的树里塞一条大输出 ⇒ 立刻裁那一条（上一条非恒真）",
     decide(shortTurns(40, "s").concat(turn("read", "b1", big(30000), { path: "D:/ws/notes/b1.md" })), hot({ keepResults: 0, stepResults: 1 }), MK).edits.length, 1)
  eq("回喂已裁的树 ⇒ 第二次 apply 后逐字节不变（幂等；已省过的项因原文变短自然不再进候选）",
     (() => {
       const fed = JSON.parse(JSON.stringify(many(16, "a")))
       apply(fed, decide(fed, cfg4({ keepResults: 2, stepResults: 1 }), MK).edits)
       const b1 = JSON.stringify(fed)
       apply(fed, decide(fed, cfg4({ keepResults: 2, stepResults: 1 }), MK).edits)
       return JSON.stringify(fed) === b1
     })(), true)

  // 裁定 R2：本批不许把 R2 清空（`dedup` 是正本里活着的键，而守卫查不出「两边都有、一边不消费」的死旋钮）。
  // 十档线以上、保留窗外的同参重复即时出手并标 R2；Task 3 才收窄（键加回 offset/limit ＋ 只在头部一档内）。
  const dupTree = many(10, "d").concat(
    turn("read", "dA", big(30000), { path: "D:/ws/notes/dup.md" }),
    turn("read", "dB", big(30000), { path: "D:/ws/notes/dup.md" }))
  const dDup = decide(dupTree, cfg4({ keepResults: 1, stepResults: 3 }), MK)
  eq("R2 仍活着：档线以上的同参重复也出手（省略集不止档线那一段）", dDup.edits.length, 10)
  eq("R2 标的是旧那一份、不是最新一份（规格 §四「R2 自己永远留最新一份」）",
     dDup.edits.filter((e) => e.rule === "R2").map((e) => e.messageIndex).join(",") + "|" + dDup.edits.some((e) => e.messageIndex === 23), "21|false")
  eq("R2 对照：同一夹具 dedup:false ⇒ 那一条回到零编辑（档线那 9 条照裁）",
     (() => { const d = decide(dupTree, cfg4({ keepResults: 1, stepResults: 3, dedup: false }), MK)
              return d.edits.length + "|" + d.edits.some((e) => e.rule === "R2") })(), "9|false")
  eq("R2 也吃水位：未越线的树里有同参重复 ⇒ 仍一条不裁（规格 §9.1 第 8 条「短中型会话零干扰」）",
     (() => { const d = decide(many(4, "w").concat(turn("read", "wA", big(30000), { path: "D:/ws/notes/wdup.md" }), turn("read", "wB", big(30000), { path: "D:/ws/notes/wdup.md" })), cfg4({ keepResults: 0, stepResults: 1 }), MK)
              return d.skip + "|" + d.edits.length })(), "|0")
  eq("R2 吃保留窗：重复组的最新一份落在窗内 ⇒ 整组只剩窗外那一条被动",
     decide(many(10, "d").concat(turn("read", "dA", big(30000), { path: "D:/ws/notes/dup.md" }), turn("read", "dB", big(30000), { path: "D:/ws/notes/dup.md" })), cfg4({ keepResults: 2, stepResults: 3 }), MK).edits.filter((e) => e.messageIndex >= 21).length, 0)

  // 裁定 R3：模型键的推导放在 trim.ts（纯函数、可离线断言、Task 4 打日志也用它）；认不出＝空串 ⇒ nowindow。
  const modelKeyOf = typeof TRIM_NS.modelKeyOf === "function" ? TRIM_NS.modelKeyOf : () => "（modelKeyOf 还没导出）"
  eq("modelKeyOf 取 providerID/id（真机事件里就是这一对）", modelKeyOf({ providerID: "alibaba-token-plan-cn", id: "qwen3.8-flash" }), "alibaba-token-plan-cn/qwen3.8-flash")
  eq("modelKeyOf 的 id 三种写法都认（读侧宽容，与 modelTag 同风格）",
     [modelKeyOf({ providerID: "p", id: "m1" }), modelKeyOf({ providerID: "p", modelID: "m2" }), modelKeyOf({ providerID: "p", name: "m3" })].join("|"),
     "p/m1|p/m2|p/m3")
  eq("modelKeyOf 缺 provider ⇒ 空串（落 nowindow，fail-closed）", modelKeyOf({ id: "m" }), "")
  eq("modelKeyOf 缺 id ⇒ 空串", modelKeyOf({ providerID: "p" }), "")
  eq("modelKeyOf 喂 null／非对象 ⇒ 空串", [modelKeyOf(null), modelKeyOf("p/m"), modelKeyOf(undefined)].join("|"), "||")

  eq("Decision 带 cut 字段（Task 4 的日志行要读它）",
     Object.keys(decide(many(3, "c"), cfg4({}), MK)).sort().join(","), "cut,edits,savedChars,skip,turns")
}

done()
