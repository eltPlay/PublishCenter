// shell-router 插件的离线自检（不起 OpenCode 也能跑，改动 index.ts 后必跑）：
//   runtime\node\node.exe --experimental-strip-types publish-pipeline\plugins\shell-router\test\offline.test.mjs
//
// 覆盖：解释器发现（含 WSL 排除、WB_BASH 优先级）、标记解析的正反两向、pwsh 调用串的引号安全。
// 只实跑才能验的三条（改写生效／默认通道没变／deny 闸没被标记绕过）见 index.ts 的 Verification。
import { findBash, extractPayload, buildInvocation, MARKER } from "../index.ts"
import assert from "node:assert"
import cp from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const found = findBash()
assert(found, "1) 没找到 bash —— 断言本身没意义，先修解释器发现")
assert(fs.existsSync(found.exe), "1) 发现的 bash.exe 不存在：" + found.exe)
assert(!/\\Windows\\System32\\/i.test(found.exe), "1) 命中了 WSL 的 bash.exe：" + found.exe)
assert(/runtime[\\/]git[\\/]bin[\\/]bash\.exe$/i.test(found.exe), "1) 期望优先用工作空间 runtime/git，实际=" + found.exe + "（" + found.why + "）")
console.log("1) 解释器发现 OK：", found.exe, "来源=", found.why)

// 2) 标记解析：带标记 ⇒ 取出载荷；载荷里的中文/管道/单引号一个字都不动
const raw = "printf '%s\\n' {1..3} | grep -c 2\r\n" + MARKER
const p2 = extractPayload(raw)
assert(p2, "2) 带标记却没解析出载荷")
assert(!p2.includes(MARKER), "2) 标记没被剥掉：" + JSON.stringify(p2))
assert(p2.includes("printf '%s\\n' {1..3} | grep -c 2"), "2) 载荷被改动：" + JSON.stringify(p2))
const p2b = extractPayload("echo 你好 世界 #use-bash")
assert(p2b === "echo 你好 世界", "2) 行尾标记形态解析错：" + JSON.stringify(p2b))
console.log("2) 标记解析（多行/行尾两种形态）OK")

// 3) 反向：不带标记绝不该被改写（否则等于把用户所有命令都换了执行器）
assert.equal(extractPayload("$PSVersionTable.PSVersion"), null, "3) 不带标记也被解析出载荷 ⇒ 会误改所有命令")
assert.equal(extractPayload("git status --short"), null, "3) 不带标记也被解析出载荷")
assert.equal(extractPayload(""), null, "3) 空命令不该产出载荷")
assert.equal(extractPayload(MARKER), null, "3) 只有标记、没有命令，应判为不改写而不是跑空文件")
console.log("3) 反向（不误改）OK")

// 4) pwsh 调用串：单引号包裹 + 内部单引号翻倍（路径含空格/中文不额外转义）
const inv = buildInvocation("D:\\a b\\bash.exe", "C:\\tmp\\opencode\\shell-router\\call-1-x.sh")
assert.equal(inv, "& 'D:\\a b\\bash.exe' 'C:\\tmp\\opencode\\shell-router\\call-1-x.sh'", "4) 调用串形态错：" + inv)
assert.equal(buildInvocation("D:\\o'b\\bash.exe", "C:\\t.sh"), "& 'D:\\o''b\\bash.exe' 'C:\\t.sh'", "4) 单引号没翻倍")
console.log("4) pwsh 调用串 OK")

// 5) 真把载荷跑一遍：证明「写文件 + bash 执行文件」这条路在中文与 POSIX 语义上是干净的
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1"))
const tmp = path.join(HERE, ".tmp-payload.sh")
// 故意写 CRLF：验证 extractPayload 的归一在「载荷经脚本文件执行」这一层真的干净
const crlf = extractPayload("printf '%s\\n' 你好 世界 | grep -c 世\r\n" + MARKER)
assert(crlf && !/\r/.test(crlf), "5) CRLF 没被归一，bash 会把 \\r 当参数：" + JSON.stringify(crlf))
fs.writeFileSync(tmp, crlf + "\n", "utf8")
const r5 = cp.spawnSync(found.exe, [tmp], { encoding: "utf8" })
assert.equal(r5.status, 0, "5) 脚本文件方式执行失败：" + r5.stderr)
assert.equal(r5.stdout.trim(), "1", "5) 中文匹配结果错：" + JSON.stringify(r5.stdout))
fs.unlinkSync(tmp)
console.log("5) 载荷文件经 bash 真跑 OK（CRLF 归一、中文不乱码、POSIX 生效）")

// 6) WB_BASH 覆盖优先级：换进程重跑发现（缓存是进程内的），env 指到已知可用的 bash 必须赢
const j6 = JSON.parse(
  cp.execFileSync(process.execPath, ["--experimental-strip-types", path.join(HERE, "probe-env.mjs")], {
    encoding: "utf8",
    env: { ...process.env, WB_BASH: found.exe },
  }),
)
assert.equal(j6.why, "env WB_BASH", "6) WB_BASH 没被优先采纳，实际来源=" + j6.why)
assert.equal(path.resolve(j6.exe).toLowerCase(), path.resolve(found.exe).toLowerCase(), "6) 覆盖指向的 exe 没被用上：" + j6.exe)
console.log("6) WB_BASH 覆盖优先级 OK")

console.log("\nshell-router 离线自检 6 项全过。")
