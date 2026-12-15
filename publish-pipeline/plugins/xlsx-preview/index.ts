// xlsx-preview —— 给 OpenCode 加一个「看 Excel 表」的代理工具（跨项目通用）。
//
// 背景（0927 用户定）
//   OpenCode 审查面板原生能渲染 HTML/CSV/PDF/图片，但把 .xlsx 一律当二进制文件，
//   且插件 API **没有**注册文件查看器的 UI 扩展点（npm 也没有现成插件）。
//   所以渲染本身是现成的，缺的只是「xlsx → HTML」这一步转换 —— 本插件补上：
//   注册工具 xlsx_preview(path[, sheet])，把表转成带样式 HTML 落到临时目录，
//   返回绝对路径；代理（或人）再交给 browser.preview 打开即为渲染后的表格。
//
// ⚠ 零依赖是硬要求（0926 handoff-on-compact 实测踩过）
//   仓内正本被全局配置以绝对路径加载时，其 import 解析从**文件自身位置**向上找
//   node_modules —— 工作空间里没有，npm 包一律 import 失败且只进服务日志。
//   故这里用纯 JS 自写解析：xlsx 就是 zip + 几个 XML（zip 解压用 node:zlib）。
//   语法保持纯 JS（.ts 仅扩展名），runtime\node 可直跑以便离线测试。
//
// 已知限制（预览用途，如实标注）
//   - 单元格样式（颜色/合并）不还原；日期按内置/自定义 numFmt 粗判，判不出的显示数字序列。
//   - 每 sheet 最多渲染 2000 行 × 80 列，超出截断并在页脚注明。
//   - 不支持 zip64 / 加密 xlsx（遇到会明确报错，不会出半张假表）。
//
// 接入（一行，全局 opencode.json 的 plugins 数组）
//   "D:\\path\\to\\workspace\\publish-pipeline\\plugins\\xlsx-preview"
//   换机若工作空间不在 D:/path/to/workspace 就改这一行（与 handoff 同约定）。
//   改完配置需重载后台服务（`opencode reload`），并用 `opencode api get /api/plugin`
//   看到 id=xlsx-preview 且 status=active 才算挂上。
//
// 离线自测（不起 OpenCode 也能验证解析器）
//   runtime\node\node.exe --experimental-strip-types 临时文件\test_xlsx_preview.mjs

import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import zlib from "node:zlib"

const MAX_ROWS = 2000
const MAX_COLS = 80

// ---------- 最小 ZIP 读取器（store + deflate，不支持 zip64/加密） ----------
function unzip(buf) {
  // 从尾部找 EOCD（PK\x05\x06）
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error("not a zip (EOCD missing) —— 可能是 zip64 或损坏")
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  if (off === 0xffffffff || count === 0xffff) throw new Error("zip64 not supported")
  const files = new Map()
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("bad central dir entry")
    const method = buf.readUInt16LE(off + 10)
    const compSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen)
    // 本地头之后才是数据（本地头的 name/extra 长度与中央目录不同，必须重读）
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const raw = buf.subarray(dataStart, dataStart + compSize)
    let data
    if (method === 0) data = raw
    else if (method === 8) data = zlib.inflateRawSync(raw)
    else throw new Error(`zip method ${method} not supported (加密/其他)`)
    files.set(name, data)
    off += 46 + nameLen + extraLen + commentLen
  }
  return files
}

// ---------- XML 小工具 ----------
function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-z]+);/g, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : m
    }
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e] ?? m
  })
}

function attr(tagText, name) {
  const m = tagText.match(new RegExp(name + '\\s*=\\s*"([^"]*)"'))
  return m ? decodeEntities(m[1]) : undefined
}

function colIndex(ref) {
  let n = 0
  for (const ch of ref) {
    if (ch >= "A" && ch <= "Z") n = n * 26 + (ch.charCodeAt(0) - 64)
    else if (ch >= "a" && ch <= "z") n = n * 26 + (ch.charCodeAt(0) - 96)
    else break
  }
  return Math.max(0, n - 1)
}

// ---------- sharedStrings ----------
function parseSharedStrings(xml) {
  if (!xml) return []
  const out = []
  const si = /<si>([\s\S]*?)<\/si>/g
  let m
  while ((m = si.exec(xml))) {
    let text = ""
    const t = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g
    let mt
    while ((mt = t.exec(m[1]))) if (mt[1] !== undefined) text += decodeEntities(mt[1])
    out.push(text)
  }
  return out
}

// ---------- workbook 顺序 + rels（sheet 名 → zip 内路径） ----------
function resolveSheetPath(workbookXml, relsXml) {
  const rels = new Map()
  if (relsXml) {
    const r = /<Relationship\s[^>]*>/g
    let m
    while ((m = r.exec(relsXml))) rels.set(attr(m[0], "Id"), attr(m[0], "Target"))
  }
  const out = []
  const s = /<sheet\s[^>]*?(?:\/>|>[\s\S]*?<\/sheet>)/g
  let m
  while ((m = s.exec(workbookXml))) {
    const name = attr(m[0], "name") || "(未命名)"
    const rid = attr(m[0], "r:id")
    let target = rid ? rels.get(rid) : undefined
    if (!target) continue
    if (target.startsWith("/")) target = target.slice(1)
    else if (!target.startsWith("xl/")) target = "xl/" + target
    out.push({ name, zipPath: target })
  }
  return out
}

// ---------- styles：哪些 xf 是日期格式 ----------
const BUILTIN_DATE_FMTS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
])
function parseDateXfs(stylesXml) {
  const dateXfs = new Set()
  if (!stylesXml) return dateXfs
  const customDate = new Set()
  const nf = /<numFmt\s[^>]*>/g
  let m
  while ((m = nf.exec(stylesXml))) {
    const id = parseInt(attr(m[0], "numFmtId"), 10)
    const code = attr(m[0], "formatCode") || ""
    if (!Number.isFinite(id)) continue
    // 含 y/m/d/h/s 且不是纯文本占位（\ 转义、"..." 段先粗剔）
    const bare = code.replace(/\\./g, "").replace(/"[^"]*"/g, "")
    if (/[ymdhsDHSYMDH]/.test(bare) && !/^[#0?.,;%Ee$@()\s\-+/:,]+$/.test(bare)) customDate.add(id)
  }
  const cx = stylesXml.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/)
  if (cx) {
    const xf = /<xf\s[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g
    let i = 0, mm
    while ((mm = xf.exec(cx[1]))) {
      const id = parseInt(attr(mm[0], "numFmtId") || "0", 10)
      if (BUILTIN_DATE_FMTS.has(id) || customDate.has(id)) dateXfs.add(i)
      i++
    }
  }
  return dateXfs
}

function serialToDate(n) {
  const ms = Math.round((n - 25569) * 86400000)
  const d = new Date(ms)
  const y = d.getUTCFullYear(), mo = String(d.getUTCMonth() + 1).padStart(2, "0"), da = String(d.getUTCDate()).padStart(2, "0")
  const hh = String(d.getUTCHours()).padStart(2, "0"), mi = String(d.getUTCMinutes()).padStart(2, "0")
  return Number.isInteger(n) ? `${y}-${mo}-${da}` : `${y}-${mo}-${da} ${hh}:${mi}`
}

// ---------- sheet ----------
function parseSheet(xml, shared, dateXfs) {
  const rows = []
  if (!xml) return rows
  const rowRe = /<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g
  let rm
  while ((rm = rowRe.exec(xml)) && rows.length < MAX_ROWS) {
    const cells = []
    const body = rm[1] || ""
    const cRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
    let cm
    let autoCol = -1
    while ((cm = cRe.exec(body)) && cells.length < MAX_COLS * 4) {
      const attrs = cm[1]
      const inner = cm[2] || ""
      const ref = attr("<c " + attrs + ">", "r")
      let col
      if (ref) col = colIndex(ref)
      else col = autoCol + 1
      autoCol = col
      const type = attr("<c " + attrs + ">", "t") || "n"
      const styleId = parseInt(attr("<c " + attrs + ">", "s") || "0", 10)
      let val = ""
      if (type === "inlineStr") {
        const t = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g
        let mt
        while ((mt = t.exec(inner))) val += decodeEntities(mt[1])
      } else {
        const vm = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/)
        if (vm) {
          const raw = decodeEntities(vm[1])
          if (type === "s") val = shared[parseInt(raw, 10)] ?? ""
          else if (type === "str" || type === "e") val = raw
          else if (type === "b") val = raw === "1" ? "TRUE" : "FALSE"
          else {
            const num = Number(raw)
            val = Number.isFinite(num) && dateXfs.has(styleId) ? serialToDate(num) : raw
          }
        }
      }
      cells.push({ col, val })
    }
    rows.push(cells)
  }
  return rows
}

// ---------- HTML 渲染 ----------
function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

const CSS = `
body{font:13px/1.65 "Microsoft YaHei",sans-serif;background:#fff;margin:16px;color:#222}
h2{font-size:16px;margin:18px 0 8px}
table{border-collapse:collapse;margin-bottom:30px}
th,td{border:1px solid #b8b8b8;padding:5px 8px;vertical-align:top;text-align:left;max-width:420px;word-break:break-word}
th{background:#f0f2f5;position:sticky;top:0;z-index:2}
td:first-child{background:#fafafa;font-weight:600}
tr:hover td{background:#fffbe8}
.note{color:#888;font-size:12px}
`

function sheetToHtml(name, rows, truncated) {
  const parts = [`<h2>${esc(name)}</h2>`]
  if (truncated) parts.push(`<p class="note">⚠ 仅预览前 ${MAX_ROWS} 行 / ${MAX_COLS} 列</p>`)
  if (!rows.length) { parts.push('<p class="note">（空表）</p>'); return parts.join("") }
  let maxCol = 0
  for (const r of rows) for (const c of r) if (c.col > maxCol) maxCol = c.col
  if (maxCol >= MAX_COLS) maxCol = MAX_COLS - 1
  const used = rows.filter((r) => r.some((c) => c.val !== ""))
  const headRows = Math.min(2, used.length)
  parts.push("<table>")
  used.forEach((r, ri) => {
    const map = new Map()
    for (const c of r) if (c.col <= maxCol && c.val !== "") map.set(c.col, c.val)
    const tag = ri < headRows ? "th" : "td"
    let tr = "<tr>"
    for (let col = 0; col <= maxCol; col++) {
      let v = map.get(col) || ""
      if (v === "" && col === 0 && tag === "td") v = "​" // 保持首列格存在
      tr += `<${tag}>${esc(v).replace(/\n/g, "<br>")}</${tag}>`
    }
    parts.push(tr + "</tr>")
  })
  parts.push("</table>")
  return parts.join("")
}

// ---------- 主转换 ----------
export function xlsxToHtml(filePath, sheetOnly) {
  const buf = fs.readFileSync(filePath)
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) throw new Error("不是标准 xlsx（文件过旧/为 xls/加密？）")
  const zip = unzip(buf)
  const text = (p) => { const d = zip.get(p); return d ? d.toString("utf8") : undefined }
  const shared = parseSharedStrings(text("xl/sharedStrings.xml"))
  const dateXfs = parseDateXfs(text("xl/styles.xml"))
  const sheets = resolveSheetPath(text("xl/workbook.xml"), text("xl/_rels/workbook.xml.rels"))
  if (!sheets.length) throw new Error("workbook.xml 里没找到任何 sheet")
  const chosen = sheetOnly ? sheets.filter((s) => s.name === sheetOnly) : sheets
  if (!chosen.length) throw new Error(`没有名为「${sheetOnly}」的表；现有：${sheets.map((s) => s.name).join("、")}`)
  const parts = [`<meta charset="utf-8"><title>${esc(path.basename(filePath))}</title><style>${CSS}</style>`,
    `<h1 style="font-size:18px">${esc(path.basename(filePath))}</h1>`,
    `<p class="note">由 xlsx-preview 插件生成 · ${new Date().toLocaleString("zh-CN")} · 源：${esc(filePath)}</p>`]
  let anyTrunc = false
  for (const sh of chosen) {
    const xml = text(sh.zipPath) || text("xl/" + sh.zipPath.split("/").pop())
    const rows = parseSheet(xml, shared, dateXfs)
    const truncated = rows.length >= MAX_ROWS
    anyTrunc = anyTrunc || truncated
    parts.push(sheetToHtml(sh.name, rows, truncated))
  }
  return parts.join("\n")
}

function outPathFor(xlsxPath) {
  const dir = path.join(os.tmpdir(), "opencode", "xlsx-preview")
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, path.basename(xlsxPath, path.extname(xlsxPath)) + ".预览.html")
}

// ---------- 插件本体（零依赖：不 import @opencode-ai/plugin，见文件头） ----------
export default {
  id: "xlsx-preview",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "xlsx_preview",
        description:
          "把 .xlsx 转成带样式 HTML 预览文件（审查面板可渲染表格）。输入 xlsx 路径与可选表名，返回生成的 HTML 绝对路径；拿到路径后调用 browser.preview 打开即可让用户看到渲染后的表格。OpenCode 面板直接点 xlsx 只会显示 Binary file，所以看 Excel 表必须先过这个工具。",
        input: {
          type: "object",
          properties: {
            path: { type: "string", description: "xlsx 文件路径（相对当前项目目录或绝对路径）" },
            sheet: { type: "string", description: "只渲染指定工作表名（默认全部）" },
          },
          required: ["path"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          try {
            let p = String(input.path || "")
            if (!path.isAbsolute(p)) p = path.resolve((context && context.directory) || process.cwd(), p)
            if (!fs.existsSync(p)) return { content: `找不到文件：${p}` }
            const html = xlsxToHtml(p, input.sheet || undefined)
            const out = outPathFor(p)
            fs.writeFileSync(out, html, "utf8")
            return {
              content:
                `已生成 HTML 预览：${out}\n` +
                "请用 browser.preview 打开该路径，审查面板会把每个工作表渲染成表格。\n" +
                "（样式不还原、日期按格式粗判、每表最多 2000 行×80 列；这些是预览用途的已知限制。）",
            }
          } catch (e) {
            return { content: "xlsx_preview 失败：" + ((e && e.message) || e) }
          }
        },
      })
    })
  },
}
