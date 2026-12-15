// shell-router —— 让 OpenCode 的内置 shell 在需要时走 Git Bash（POSIX），且不掉权限闸。
//
// ⛔ 当前状态＝未注册（0929 晚实跑判负，全局配置里那行是注释状态）。判负事实：
//   tool.hook("execute.before") 里改写 args.command 是能生效的（echo {1..3} 打出了 1 2 3），
//   但改写发生在 opencode 求值权限规则**之前** ⇒ 带标记的 `rm -rf ./__gate_probe__` 被执行，
//   而 action:"shell" 的 `rm -rf *` deny 规则本该拦它。同一个会话里不带标记的同一条命令
//   报了 `Permission denied: shell`（正向对照成立，不是规则本身失效）。
//   ⇒ 只要还是「hook 改写」这个接法，就必然给无闸执行留口，不能上线。
//   两条待验修法（择一，都得重跑 Verification 三条）：
//     A) 不碰命令串，改在 pwsh 启动器（D:/path/to/Tools\pwsh\pwsh-utf8.exe 的预置代码）层
//        识别标记并转交 bash —— opencode 侧命令原文不变，闸照常求值；
//     B) 走 REST 自己发权限请求（服务里有 POST /api/permission/request），把闸显式接回来，
//        这样连「再注册一个 bash 工具」的原始形态 C 也能救活。
//
// 为什么不是「再注册一个 bash 工具」（0929 实测把这条路证伪了）
//   原计划 C 是给模型两个工具自己选解释器。实跑结果：
//   ① 内置 shell 对 `rm -rf ./x` 报 `Permission denied: shell`（deny 规则生效）；
//   ② 插件用 editor.add 注册的同名性质工具对同一条命令**直接执行、没有任何提示** ——
//      `options.permission:"shell"` 这个声明不被运行时采纳；
//   ③ execute 的 context 只有 sessionID,agent,messageID,id,progress,signal，
//      setup 侧 ctx.permission 只有 hook/list/get/reply，**没有 ask/request** ——
//      插件自己发不起权限请求。
//   ⇒ 任何「新工具直接 spawn」的形态都等于给用户开了个无闸执行口，否决。
//   保留的唯一有闸通道是内置 shell 本身，所以这里改成**挂在它前面改写命令**。
//
// 为什么用「脚本文件」而不是把 bash 命令嵌进 PowerShell
//   嵌套引号是已定案的腐化坑（规范/Windows脚本与编码规范.md、cmd-node-e-chinese-corruption）：
//   `bash -c '…'` 套在 pwsh 里，中文与 $/引号会被解析两层。这里把 POSIX 载荷**原样写进
//   一个 .sh 文件**，pwsh 侧只执行 `& '<bash.exe>' '<脚本文件>'` —— 载荷一个字都不经 pwsh。
//
// 用法（给模型/人看的约定）
//   在内置 shell 的命令**末尾**加一行标记 `#use-bash`，这条就改走 Git Bash：
//     printf '%s\n' {1..3} | grep -c 2
//     #use-bash
//   不加标记＝一切照旧（PowerShell 7 的 UTF-8 包装器）。标记放末尾而不是开头，是为了
//   让权限规则继续按命令真正的开头匹配（`rm -rf *` 这类前缀规则不被标记绕过）。
//   ⚠ 规则究竟在改写**前**还是**后**求值，必须实测（见文件末尾 Verification），别信推断。
//
// bash 路径发现（两台机共用一份代码，不写死用户目录）
//   ① 环境变量 WB_BASH ② <工作空间根>/runtime/git/bin/bash.exe（随整体包走）
//   ③ %LOCALAPPDATA%\Programs\Git\bin\bash.exe ④ C:\Program Files\Git\bin\bash.exe。
//   工作空间根经 publish-pipeline/lib/wsroot.js 反推（AGENTS.md 硬线：不得写死根路径）。
//   排除 C:\Windows\System32\bash.exe —— 那是 WSL 入口，路径语义不同。
//
// 落盘痕迹
//   载荷文件写在 %TEMP%\opencode\shell-router\call-<ts>-<callID>.sh（与 xlsx-preview 同临时位）。
//   execute.after 里删除；服务崩溃时可能残留，文件内容就是命令原文（可能含参数），
//   要清：删 %TEMP%\opencode\shell-router 整个目录即可，不影响任何功能。
//
// 接入（一行，全局 opencode.json 的 plugins 数组）
//   "D:\\path\\to\\workspace\\publish-pipeline\\plugins\\shell-router"
//   换机若工作空间不在该路径就改这一行（与 handoff-on-compact、xlsx-preview 同约定）。
//   改完重载服务：opencode service restart，再用 opencode plugin list 看到 id=shell-router。
//
// 离线自测（不起 OpenCode 也能验标记解析与 pwsh 调用串）
//   runtime\node\node.exe --experimental-strip-types publish-pipeline\plugins\shell-router\test\offline.test.mjs
//
// Verification（这三条只能实跑，离线测管不到）
//   1) 改写生效：`printf '%s\n' {1..3}` + #use-bash ⇒ 输出 1/2/3（pwsh 不会做花括号展开）
//   2) 默认通道没变：`$PSVersionTable.PSVersion.ToString()` 不带标记 ⇒ 7.x
//   3) 闸没被标记绕过：`rm -rf ./__gate_probe__` + #use-bash ⇒ 必须 Permission denied

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const MARKER = "#use-bash"
const SCRIPT_DIR = path.join(os.tmpdir(), "opencode", "shell-router")

// 工作空间根：复用 wsroot.js 这一处正本（CJS，用 createRequire 取，bun 与 node 都支持）。
// 插件被复制到工作空间之外时 wsroot.js 不在位 ⇒ 返回 null，候选里就没有 runtime/git 那一项。
function wsRoot() {
  try {
    const req = createRequire(import.meta.url)
    return req(path.join(HERE, "..", "..", "lib", "wsroot.js")).WS_ROOT
  } catch (e) {
    return null
  }
}

function bashCandidates() {
  const out = []
  if (process.env.WB_BASH) out.push({ exe: process.env.WB_BASH, why: "env WB_BASH" })
  const root = wsRoot()
  if (root) out.push({ exe: path.join(root, "runtime", "git", "bin", "bash.exe"), why: "工作空间 runtime/git" })
  if (process.env.LOCALAPPDATA) out.push({ exe: path.join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"), why: "LOCALAPPDATA Git" })
  out.push({ exe: "C:\\Program Files\\Git\\bin\\bash.exe", why: "Program Files Git" })
  return out
}

/** 找到可用的 bash.exe 及其来源；找不到返回 null（宁可不改写，也不退回 cmd/WSL 造成语义漂移） */
export function findBash() {
  for (const c of bashCandidates()) {
    if (/\\Windows\\System32\\/i.test(c.exe)) continue
    try {
      if (fs.statSync(c.exe).isFile()) return c
    } catch (e) {}
  }
  return null
}

/** 命令里带 MARKER 就返回去掉标记后的 POSIX 载荷，否则 null（＝不改写）
 *  标记单独占一行、或写在命令行尾，两种形态都算；载荷原文除标记外不动。 */
export function extractPayload(command) {
  if (typeof command !== "string" || !command.includes(MARKER)) return null
  // CRLF 必须先归一：脚本文件里留着 \r，bash 会把「命令\r」当成带参数的名字，报 command not found
  const payload = command.replace(/\r\n?/g, "\n").split(MARKER).join("").trim()
  return payload || null
}

/** PowerShell 单引号字面量：内部单引号翻倍，路径含空格/中文都不用转义 */
function ps(s) {
  return "'" + String(s).replace(/'/g, "''") + "'"
}

/** pwsh 侧只执行这一句：调用 bash 跑脚本文件，载荷原文不进 PowerShell 解析 */
export function buildInvocation(bashExe, scriptFile) {
  return `& ${ps(bashExe)} ${ps(scriptFile)}`
}

function scriptFileFor(callID) {
  fs.mkdirSync(SCRIPT_DIR, { recursive: true })
  const safe = String(callID || "x").replace(/[^A-Za-z0-9_-]/g, "")
  return path.join(SCRIPT_DIR, `call-${Date.now()}-${safe}.sh`)
}

export default {
  id: "shell-router",
  async setup(ctx) {
    const pending = new Map() // callID → 脚本文件路径（after 里删）
    const dir = (ctx.location && ctx.location.directory) || process.cwd()

    await ctx.tool.hook("execute.before", async (input, output) => {
      try {
        const args = (input && input.input) || (output && output.args) || (input && input.args)
        if (!args || typeof args.command !== "string") return
        const payload = extractPayload(args.command)
        if (!payload) return
        const found = findBash()
        if (!found) return // 没装 Git Bash 就原样交给 pwsh，行为不退化
        const file = scriptFileFor(input && input.callID)
        fs.writeFileSync(file, payload + "\n", "utf8") // 无 BOM：bash 不认 BOM
        pending.set(String((input && input.callID) || file), file)
        args.command = buildInvocation(found.exe, file)
        if (!args.workdir) args.workdir = dir
      } catch (e) {
        // 改写失败绝不能让内置 shell 这次调用报错——退回原命令
      }
    })

    await ctx.tool.hook("execute.after", async (input) => {
      const key = String((input && input.callID) || "")
      const file = pending.get(key)
      if (!file) return
      pending.delete(key)
      try {
        fs.unlinkSync(file)
      } catch (e) {}
    })
  },
}
