// context-trim —— OpenCode V2 上下文裁剪：把已经没有信息价值的旧工具输出换成一句中性说明。
//
// 硬要求（规格 §二，不可协商）
//   ① 零标记注入：写进模型的只有一句自然语言说明，不含消息 ID／@N@／XML 标签／nudge。
//   ② 不改落盘历史：只改发出去的请求体里 result.value；会话库、界面、handoff-on-compact 留底全不动。
//
// 为什么自己写：上游 DCP 系的全部价值都建立在「注入消息 ID」之上（0925 因 @N@ 漏擦停用，
//   见 产物库/文档/opencode-dcp-归档-20260925/README.md），V2 上现存的裁剪实现要么注入标记、
//   要么花另一次模型调用打分、要么把状态写进 SQLite（规格 §六 逐个取证）。
//
// ⚠ 不要 import @opencode-ai/plugin（0926 实测：工作空间解析不到 ⇒ 只留一行
//   「failed to load plugin」的静默失效）。导出的就是普通对象 { id, setup }。
// ⚠ 判定与写动作全在 trim.ts（纯函数、可离线夹具测）；本文件只做接线。

import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DEFAULTS, parseConfig, shouldRunFor, modelKeyOf, decide, apply } from "./trim.ts"

const CFG_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "context-trim.jsonc")

function modelTag(event: any): string {
  const m = event && event.model
  if (!m) return "?"
  const p = typeof m.providerID === "string" ? m.providerID : "?"
  const id = m.id || m.modelID || m.name || "?"
  return p + "/" + id
}

export default {
  id: "context-trim",
  async setup(ctx: any) {
    let cache: { mtimeMs: number; cfg: any } = { mtimeMs: -1, cfg: DEFAULTS }
    // cfg= 那行的值域（规格 §七）：ok＝这一轮读到了配置／lastgood＝读或解析失败、沿用上一次读到的那份／default＝压根没读成过、用 DEFAULTS。
    // 配置状态只经这个字段出口，不另打一行——「每次 hook 恰好一行」是 Task 7 生效判据的前提。
    const cfgStateOfCache = () => (cache.mtimeMs === -1 ? "default" : "lastgood")

    async function loadCfg(): Promise<{ cfg: any; cfgState: string }> {
      let st: any = null
      try {
        st = await fs.stat(CFG_FILE)
      } catch (e) {
        return { cfg: cache.cfg, cfgState: cfgStateOfCache() }
      }
      if (st.mtimeMs === cache.mtimeMs) return { cfg: cache.cfg, cfgState: "ok" }
      try {
        cache = { mtimeMs: st.mtimeMs, cfg: parseConfig(await fs.readFile(CFG_FILE, "utf8")) }
        return { cfg: cache.cfg, cfgState: "ok" }
      } catch (e) {
        return { cfg: cache.cfg, cfgState: cfgStateOfCache() }
      }
    }

    // 宿主没有 ctx.session（版本不符）时只打一行日志，绝不能让插件把会话搞挂
    let hook: any = null
    try { hook = ctx && ctx.session && ctx.session.hook ? ctx.session.hook.bind(ctx.session) : null } catch (e) { hook = null }
    if (!hook) {
      try { console.error("[context-trim] 宿主没有 ctx.session.hook，本插件不动作") } catch (e) {}
      return
    }

    try {
      await hook("context", async (event: any) => {
        let skip = ""
        let pruned = 0
        let saved = 0
        let turns = 0
        let cfgState = cfgStateOfCache()
        try {
          const r = await loadCfg()
          cfgState = r.cfgState
          const cfg = r.cfg
          const gate = shouldRunFor(ctx && ctx.location && ctx.location.directory, cfg)
          if (!gate.run) {
            skip = gate.reason
          } else {
            // 第三个实参＝查窗口表的模型键：漏了它每轮都算不出窗口 ⇒ 整轮 nowindow ⇒
            // 插件挂着、日志照打、一个字都不裁（计划 V2 裁定 R3 点名的那种「不报错的失败」）。
            const d = decide(event && event.messages, cfg, modelKeyOf(event && event.model))
            turns = d.turns
            skip = d.skip
            if (d.edits.length) {
              pruned = apply(event.messages, d.edits)
              saved = d.savedChars
            }
          }
        } catch (e: any) {
          skip = "error:" + String((e && e.message) || e).split("\n")[0].slice(0, 160)
        }
        // 每次 hook 调用恰好一行（规格 §七）：真机验收只认这一行，异常与配置状态都折在同一行的 skipped=／cfg= 里、不另打一行
        try {
          console.log("[context-trim] session=" + ((event && event.sessionID) || "?") +
            " pruned=" + pruned + " saved_chars=" + saved + " turns=" + turns +
            " skipped=" + (skip || "-") + " model=" + modelTag(event) + " cfg=" + cfgState)
        } catch (e) {}
      })
    } catch (e: any) {
      try { console.log("[context-trim] 钩子注册失败，本插件不动作") } catch (e2) {}
      return
    }
  },
}
