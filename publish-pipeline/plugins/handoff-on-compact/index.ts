// handoff-on-compact —— 上下文压缩「发生之前」自动落一份会话交接文档。
// 跨项目通用：任何项目里，只要上下文要压缩，就在那个项目里落一份留底。
//
// 为什么存在
//   压缩是有损的：旧对话被换成摘要，细节不再发给模型。摘要虽含
//   Objective / Next Move，但它按 OpenCode 的取舍写，不是我们能指定的。
//   本插件在压缩真正发生之前，把「将被摘要掉的转录」原样落一份，让下一个
//   会话（或人）能捡起被摘要舍掉的细节，而不依赖摘要的取舍。
//
// 触发时机
//   ctx.session.hook("compaction") —— 文档原文：runs for checkpoint summaries,
//   `event.messages` 是「将被摘要的转录」，OpenCode 在 hook 跑完之后才追加摘要 prompt。
//   所以此刻转录还在，落盘的是压缩前的完整进度。
//
// 落点（两级，逐级回退 —— 这是「跨项目通用」的关键）
//   ① <项目目录>\产物库\文档\会话交接\        —— 本工作空间走这条（可入 git、随包走）
//   ② <项目目录>\.opencode\handoffs\           —— 别的项目走这条（OpenCode 约定目录，不要求先有 产物库）
//   判断依据只看「项目里有没有 产物库\文档」；两级都不通就静默放弃（见下面的容错）。
//
// ⚠ 为什么不用 `import { Plugin } from "@opencode/plugin"`（0926 实测踩过）
//   官方文档所有例子都写成 `Plugin.define({...})`，但 `@opencode/plugin` 是 OpenCode 自己
//   依赖树里的包，**工作空间/普通项目下解析不到** —— 加载会失败，且只体现在
//   `opencode api get /api/plugin` 的 state.status=failed + 日志一行 WARN（不弹错、不阻塞）。
//   实测日志原文：Cannot find package '@opencode/plugin' imported from ...index.ts
//   故这里直接 `export default { id, setup }`，零外部依赖。
//
// ⚠ 落点也不能放工作空间根目录的 `.opencode\plugins\`
//   OpenCode 会自动加载它，省一行配置，但工作空间根目录有「保留内容白名单」，
//   根下多出 `.opencode/` 会让 `selfcheck` 报红「根目录出现白名单外条目」。
//   而本插件由全局配置以绝对路径接入，放在 `publish-pipeline\plugins\` 即可
//   （还自动随整体包/U 盘走），无需占根目录。
//
// 预算与容错
//   单条消息截 8000 字符、最多 300 条、整个文件上限约 2 MB。
//   整个 hook 包在 try/catch 里：留底失败绝不影响压缩本身（只写一行服务日志）。
//   不设 event.result，所以 OpenCode 自己的摘要照常生成（留底，不替代）。

import fs from "node:fs/promises"
import path from "node:path"

const PER_MESSAGE_CHARS = 8000
const MAX_MESSAGES = 300
const MAX_TOTAL_BYTES = 2 * 1024 * 1024

function renderOne(msg, index) {
  let role = "?"
  try {
    role = (msg && (msg.role || msg.type)) || "?"
  } catch (e) {}
  let text = ""
  try {
    text = JSON.stringify(msg, null, 1) || String(msg)
  } catch (e) {
    text = "[unserializable: " + ((e && e.message) || "?") + "]"
  }
  if (text.length > PER_MESSAGE_CHARS) text = text.slice(0, PER_MESSAGE_CHARS) + "\n…[truncated]"
  return "### " + (index + 1) + ". " + role + "\n\n```json\n" + text + "\n```\n"
}

async function pickDir(root) {
  const ws = path.join(root, "产物库", "文档")
  try {
    await fs.access(ws)
    return { dir: path.join(ws, "会话交接"), where: "产物库/文档/会话交接" }
  } catch (e) {
    // 不是本工作空间形态 → 退回项目内的 OpenCode 约定目录
    return { dir: path.join(root, ".opencode", "handoffs"), where: ".opencode/handoffs" }
  }
}

export default {
  id: "handoff-on-compact",
  async setup(ctx) {
    await ctx.session.hook("compaction", async (event) => {
      try {
        const root = ctx.location && ctx.location.directory
        if (!root) return

        const picked = await pickDir(root)
        await fs.mkdir(picked.dir, { recursive: true })

        const messages = Array.isArray(event.messages) ? event.messages : []
        const kept = messages.slice(-MAX_MESSAGES)

        const head = [
          "# 会话交接（压缩前自动生成）",
          "",
          "- 会话：`" + (event.sessionID || "?") + "`",
          "- 项目：`" + root + "`",
          "- 生成时间：" + new Date().toISOString(),
          "- 触发：上下文压缩（compaction）真正发生**之前**",
          "- 说明：这是**将被摘要掉的转录原文**，用于留底；OpenCode 自己的摘要照常生成，不由此文件替代。",
          "- 转录条数：" + messages.length + "（文件保留最后 " + kept.length + " 条）",
          "",
          "---",
          "",
        ].join("\n")

        let body = head
        for (let i = 0; i < kept.length; i++) {
          const chunk = renderOne(kept[i], messages.length - kept.length + i)
          if (Buffer.byteLength(body + chunk, "utf8") > MAX_TOTAL_BYTES) {
            body += "\n> ⚠ 已达 2 MB 上限，更早的转录未写入本文件。\n"
            break
          }
          body += chunk + "\n"
        }

        const stamp = new Date().toISOString().replace(/[:.]/g, "-")
        const file = path.join(picked.dir, stamp + "-" + (event.sessionID || "session") + ".md")
        await fs.writeFile(file, body, "utf8")
      } catch (err) {
        // 留底绝不能让压缩本身失败
        try {
          console.error("[handoff-on-compact] 留底失败：" + ((err && err.message) || err))
        } catch (e) {}
      }
    })
  },
}
