// xlsx-preview 插件的离线自检（不起 OpenCode 也能跑，改动 index.ts 后必跑）：
//   runtime\node\node.exe --experimental-strip-types publish-pipeline\plugins\xlsx-preview\test\offline.test.mjs
// fixture-dates.xlsx＝openpyxl 造的最小夹具（日期序列/换行/&<>转义/普通数字，随仓走）；
// 示例企业D分析表是真实工作簿抽检位——在仓则验，换机没有该文件就跳过（不影响判定）。
import { xlsxToHtml } from "../index.ts"
import fs from "node:fs"
import path from "node:path"
import assert from "node:assert"

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1"))

// ---- 1) 夹具：日期/换行/转义/数字 ----
const fx = path.join(HERE, "fixture-dates.xlsx")
const h1 = xlsxToHtml(fx)
assert(h1.includes("测试"), "sheet name missing")
assert(/2026-09-27/.test(h1), "date serial not rendered as date")
assert(h1.includes("含换行<br>的第二格"), "newline cell broken")
assert(h1.includes("X&amp;&lt;tag&gt;"), "entity escaping broken")
assert(h1.includes("123.45"), "plain number dropped")
assert(h1.includes("45123.5"), "undated numeric mangled")
console.log("PASS 夹具（日期/换行/转义/数字）")

// ---- 2) sheet 过滤 + 错误提示 ----
assert.throws(() => xlsxToHtml(fx, "不存在"), /现有：测试/)
console.log("PASS 过滤与错误提示")

// ---- 3) 真实工作簿抽检（在则验） ----
const real = "D:\\path\\to\\workspace\\产物库\\文档\\示例企业D-AI信源分析表-20260927.xlsx"
if (fs.existsSync(real)) {
  const h2 = xlsxToHtml(real)
  assert(h2.includes("AI信源分析") && h2.includes("媒体汇总（优先投放）"), "sheet titles missing")
  assert(h2.includes("东莞工装设计公司哪家好？"), "A3 missing")
  assert(h2.includes("唯一被正文点名的示例企业D位"), "star cell missing")
  const h3 = xlsxToHtml(real, "媒体汇总（优先投放）")
  assert(!h3.includes("东莞工装设计公司哪家好？") && h3.includes("顺企网"), "filter wrong")
  console.log("PASS 真实工作簿（示例企业D分析表）", h2.length, "chars")
} else {
  console.log("SKIP 真实工作簿抽检（示例企业D分析表不在位）")
}
console.log("ALL PASS")
