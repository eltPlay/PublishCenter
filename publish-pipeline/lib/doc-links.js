'use strict';
// doc-links.js —— 「文档正文里的链接」的唯一读取实现（1210 立）。
//
// 为什么单独成模块：`scripts/check_links.js`（站内断链巡检 + 台账旧链对账）与
//   `scripts/monthly_summary.js`（月度交付汇总里的「链接数」）都要做同一件事——
//   从 markdown/文本里把 URL 抠出来、把「每日链接汇总」那种表格行的平台列归一。
//   两处各写一份正则必然漂（AGENTS.md「同一件事只允许有一处正文」），
//   漂的表现就是巡检说「台账还有 81 条旧链」、月报说「链接数 40」，谁也不服谁。
//
// 三条判据都住在这里：
//   1) **URL 边界**：中文正文里 URL 后面常紧跟「）、，。」，边界收不对就会把标点算进链接（1105 踩过）。
//   2) **平台列归一**：`每日链接汇总` 用英文 key（shunqi/weixin），`链接汇总表` 用中文名（微信公众号/百家号）。
//      key↔中文名**不手抄**，运行时从 `publish-pipeline/auth-manager/platforms.js` 的 label 反推
//      （与 collect_links.py 同一招），反推不到才按「未知平台」留原值。
//   3) **迁移映射**：栏目迁移后的「旧 URL → 新 URL」唯一正本＝盘点文档第六节的表格
//      （`产物库/文档/示例企业F/2026-12/示例企业F-官网行业动态栏目盘点-20261210.md`），
//      本模块只**解析**它，绝不复制一份 id 清单进代码——复制的那份第二天就会和文档漂。
//
// 用法：const dl = require('../lib/doc-links');
// 退出码不涉及本模块（纯函数 + 只读遍历）。

const fs = require('fs');
const path = require('path');

const { ws, WS_ROOT } = require('./wsroot');

// URL 字符集：排除空白、引号、尖括号、方括号、竖线与**中文标点/汉字**（中文标题紧跟链接时不算进 URL）。
// 结尾再剪一次 ASCII 标点（句号/逗号/分号/冒号/叹号/问号/星号/下划线/反引号/闭合括号）。
const URL_RE = /https?:\/\/[^\s<>"'`[\]|\\^{}（）〔〕【】，。；：、！？“”‘’…—]+/g;
const TRAIL = /[),.;:!?*_'"`\]）】」』]+$/;
const HTML_ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" };

function decodeEntities(s) {
  return String(s).replace(/&(?:amp|lt|gt|quot|#39|apos);/g, (m) => HTML_ENTITIES[m] || m);
}

/** 从一段文本里抠 URL（带行号）。返回 [{url, line}]，同一行重复出现就重复给。 */
function extractUrls(text) {
  const out = [];
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let m;
    URL_RE.lastIndex = 0;
    while ((m = URL_RE.exec(lines[i]))) {
      const url = decodeEntities(m[0]).replace(TRAIL, '');
      if (url.length > 12) out.push({ url, line: i + 1 });
    }
  }
  return out;
}

/** 去重键：scheme+host 小写、去 fragment、去末尾斜杠（`/a/` 与 `/a` 视作同一个站内地址）。
 *  ⚠ 路径段**保持原大小写**——PbootCMS 的产品 id 与后台地址都区分大小写，把路径压成小写会得到一个抓不到的地址。 */
function urlKey(u) {
  let s = String(u || '').trim();
  const hash = s.indexOf('#');
  if (hash >= 0) s = s.slice(0, hash);
  const p = parseUrl(s);
  if (!p) return s.toLowerCase();
  const cleanPath = p.path.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return p.scheme + '://' + p.host + cleanPath + (p.query ? '?' + p.query : '');
}

function parseUrl(u) {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]+)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(String(u || '').trim());
  if (!m) return null;
  return { scheme: m[1].toLowerCase(), host: m[2].toLowerCase(), path: m[3] || '/', query: m[4] || '', hash: m[5] || '' };
}

/* ---------------------------------- 平台名归一 ---------------------------------- */

const PLATFORMS_FILE = path.join(WS_ROOT, 'publish-pipeline', 'auth-manager', 'platforms.js');
let _labelMap = null;

/** 运行时从 auth-manager/platforms.js 反推「中文名 → key」（不手抄表）。读不到返回空表，调用方按原值留痕。 */
function platformLabelMap(file) {
  if (_labelMap && !file) return _labelMap;
  const map = new Map();
  let src = '';
  try { src = fs.readFileSync(file || PLATFORMS_FILE, 'utf8'); } catch (e) { src = ''; }
  // 与 collect_links.py 同一招：按「两空格 + key: {」切段，段内前 400 字符找 label。
  // 不用 [\s\S]*? 配 ^ 锚点做整段匹配——那种写法在多行模式下会把下一层的 } 也算进段里，平台一多就串味。
  for (const m of src.matchAll(/^ {2}([A-Za-z0-9_]+): \{/gm)) {
    const at = m.index + m[0].length;
    const seg = src.slice(at, at + 400);
    const lm = /label:\s*'([^']+)'/.exec(seg);
    if (!lm) continue;
    const key = m[1];
    const label = lm[1];
    map.set(label, key);
    map.set(label.replace(/[（(].*$/, '').trim(), key);   // 「知乎（专栏）」→「知乎」
    map.set(key.toLowerCase(), key);
  }
  if (!file) _labelMap = map;
  return map;
}

/** 表格里的平台列 → 归一 key；认不出就返回 `(未识别)平台原文` 之外的原样小写，绝不猜成别家。 */
function normalizePlatform(raw, map) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = map || platformLabelMap();
  const hit = m.get(s) || m.get(s.replace(/[（(].*$/, '').trim());
  if (hit) return hit;
  return s.toLowerCase();
}

/** 页面 HTML 里的 `<a href>`（跳过 #anchor / mailto / tel / javascript）；懒加载图不参与。 */
function parseHrefs(html) {
  const out = [];
  const re = /<a\b[^>]*?(?<![\w-])href\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const raw = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] || '';
    const href = decodeEntities(raw).trim();
    if (!href || href.startsWith('#') || /^(mailto|tel|javascript|data):/i.test(href)) continue;
    out.push(href);
  }
  return out;
}

/** 相对地址 → 绝对地址（只处理 `/x`、`./x`、`x` 三种与 `//host` 协议相对，不做 base 标签）。 */
function resolveHref(href, pageUrl) {
  const p = parseUrl(href);
  if (p) return href;
  if (href.startsWith('//')) {
    const base = parseUrl(pageUrl);
    return base ? base.scheme + ':' + href : href;
  }
  const page = parseUrl(pageUrl);
  if (!page) return href;
  const origin = page.scheme + '://' + page.host;
  if (href.startsWith('/')) return origin + href.replace(/\/{2,}/g, '/');
  const dir = page.path.includes('/') ? page.path.slice(0, page.path.lastIndexOf('/') + 1) : '/';
  return origin + (dir + href).replace(/\/{2,}/g, '/');
}

/* ---------------------------------- 链接表格 ---------------------------------- */

const PLATFORM_COLS = ['平台', '渠道', '媒体'];
const LINK_COLS = ['链接', 'URL', 'url', '地址', '公开链接', '出稿链接', '发布链接'];
const TITLE_COLS = ['标题', '篇名'];
const STATUS_COLS = ['状态'];
const SPLIT_CELL = (line) => line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
const SEP_ROW = /^\s*\|[\s|:-]+\|\s*$/;

/**
 * 解析 markdown 表格里「同时有平台列与链接列」的行（每日链接汇总 / 链接汇总表 / 媒体映射都长这样）。
 * 返回 [{platform, platformRaw, title, status, url, line}]；没有合格表头就返回空数组（**不猜列**）。
 */
function parseLinkTables(text) {
  const rows = [];
  let cols = null;
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^\s*\|/.test(line)) { cols = null; continue; }
    if (SEP_ROW.test(line)) continue;
    const cells = SPLIT_CELL(line);
    const idx = (names) => { for (const n of names) { const k = cells.indexOf(n); if (k >= 0) return k; } return -1; };
    const pCol = idx(PLATFORM_COLS), lCol = idx(LINK_COLS);
    if (pCol >= 0 && lCol >= 0) { cols = { p: pCol, l: lCol, t: idx(TITLE_COLS), s: idx(STATUS_COLS), via: cells[pCol] }; continue; }
    if (!cols) continue;
    const url = cells[cols.l] || '';
    if (!/^https?:\/\//i.test(url)) continue;                 // 「（草稿）」「—」这些占位不算一条链接
    const raw = cells[cols.p] || '';
    rows.push({
      platform: normalizePlatform(raw), platformRaw: raw, via: cols.via || '平台',
      title: cols.t >= 0 ? (cells[cols.t] || '') : '',
      status: cols.s >= 0 ? (cells[cols.s] || '') : '',
      url, line: i + 1
    });
  }
  return rows;
}

/** 一段文本里的「可数链接」＝去重后的 http(s) URL 数（表格占位与锚点自然被 extractUrls 排除）。 */
function countUrls(text) {
  const seen = new Set();
  for (const { url } of extractUrls(text)) seen.add(urlKey(url));
  return seen.size;
}

/** 一份文档里「能算作交付链接」的行：表格链接列（带平台）＋正文裸 URL。
 *  表格行里 链接列写 `—`/`（草稿）`、URL 只出现在备注列的那些，**不计**——那不是对外链接（1105 定过的口径）。
 *  跨文档去重由调用方按 urlKey 做（同一篇在结果文档与链接汇总表里出现两次只数一条）。 */
function linksFromDoc(text, opts) {
  const o = opts || {};
  const rows = [];
  const tableRows = parseLinkTables(text);
  const tableLines = new Set(tableRows.map((r) => r.line));
  for (const r of tableRows) rows.push({ url: r.url, platform: r.platform || o.defaultPlatform || '(未标平台)', via: r.via, title: r.title, inTable: true, line: r.line });
  for (const u of extractUrls(text)) {
    if (tableLines.has(u.line)) continue;
    rows.push({ url: u.url, platform: o.prosePlatform || '(正文/未标平台)', via: '正文', title: '', inTable: false, line: u.line });
  }
  return rows;
}

/** 按二级标题切段（`## 示例企业A` 那种「一份文档写多家客户」的链接汇总/出稿链接台账就靠它归位）。 */
function splitSections(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let cur = { title: '(文首)', start: 0 };
  for (let i = 0; i < lines.length; i++) {
    const m = /^##\s+(.+?)\s*$/.exec(lines[i]);
    if (m) { cur.end = i; out.push(cur); cur = { title: m[1], start: i }; }
  }
  cur.end = lines.length;
  out.push(cur);
  for (const s of out) {
    if (s.end <= s.start) { s.text = ''; continue; }
    s.text = lines.slice(s.start + 1, s.end).join('\n');
    s.textLines = lines.slice(s.start + 1, s.end);
  }
  return out.filter((s) => s.text.trim());
}

/* ---------------------------------- 文件遍历 ---------------------------------- */

const DEFAULT_EXTS = ['.md', '.txt', '.json', '.csv', '.html'];
const DEFAULT_SKIP_DIRS = ['node_modules', '.git', '_trash', '__pycache__', '.obsidian'];

/**
 * 递归遍历文本文件（不跟随 junction/symlink——与 pc-maintenance 同一条硬线：跟链接下钻会把盘外目录吸进扫描面）。
 * 返回 { files, skipped }：files=[{path, rel, size, zone}]，zone＝'active'|'archive'。
 */
function walkTextFiles(root, opts) {
  const o = opts || {};
  const exts = o.exts || DEFAULT_EXTS;
  const skipDirs = new Set((o.skipDirs || DEFAULT_SKIP_DIRS).map((d) => d.toLowerCase()));
  const maxFileBytes = o.maxFileBytes || 4 * 1024 * 1024;
  const maxFiles = o.maxFiles || 20000;
  const archiveHints = (o.archiveHints || ['_归档', '/归档/', 'RepoWiki']).map((s) => s.toLowerCase());
  const out = [];
  let skipped = 0;
  const walk = (dir) => {
    if (out.length >= maxFiles) { skipped++; return; }
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { skipped++; return; }
    for (const e of ents) {
      const abs = path.join(dir, e.name);
      let st;
      try { st = fs.lstatSync(abs); } catch (err) { skipped++; continue; }
      if (st.isSymbolicLink()) { skipped++; continue; }              // 只报不跟随（测试钉这条）
      if (st.isDirectory()) {
        if (skipDirs.has(e.name.toLowerCase()) || e.name.startsWith('.git')) continue;
        walk(abs);
        continue;
      }
      if (!st.isFile()) continue;
      const low = e.name.toLowerCase();
      if (!exts.some((x) => low.endsWith(x))) continue;
      if (st.size > maxFileBytes) { skipped++; continue; }
      const rel = path.relative(root, abs).split(path.sep).join('/');
      const zone = archiveHints.some((h) => ('/' + rel.toLowerCase()).includes(h)) ? 'archive' : 'active';
      out.push({ path: abs, rel, size: st.size, zone });
    }
  };
  try { if (fs.lstatSync(root).isDirectory()) walk(root); } catch (e) { return { files: [], skipped: 0, error: '读不到目录：' + e.message }; }
  return { files: out, skipped, error: null };
}

/* ---------------------------------- 迁移映射 ---------------------------------- */

const DEFAULT_MAPPING_DOC = '产物库/文档/示例企业F/2026-12/示例企业F-官网行业动态栏目盘点-20261210.md';
const MOVED_ROW = /^\|\s*(\d{2,4})\s*\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|\s*$/;

/**
 * 解析盘点文档「六、迁移执行结果」表格里已迁篇目的 `旧 URL → 新 URL`。
 * 表形＝| id | 标题 | 原栏目 | 新栏目 | 正文长度前后 | 新 URL |，只认**新 URL 落在新栏目目录下**的行。
 * 返回 { byId, byOldUrl, oldDir, newDir, count, doc, errors }；解析不出任何一行 ⇒ errors 非空（**别当成「没有旧链」**）。
 */
function readMigrationMapping(opts) {
  const o = opts || {};
  const root = o.root || WS_ROOT;
  // 相对路径按**调用方给的 root** 解析（不是 process.cwd()）：夹具目录、客户机上的平行工作空间都靠这条。
  const file = o.file ? (path.isAbsolute(o.file) ? o.file : path.join(root, o.file)) : path.join(root, DEFAULT_MAPPING_DOC);
  const oldDir = o.oldDir || 'industry-trends';
  const newDir = o.newDir || 'purchase-knowledge';
  const errors = [];
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { byId: new Map(), byOldUrl: new Map(), oldDir, newDir, count: 0, doc: file, errors: ['映射正本读不到：' + e.message] }; }
  const byId = new Map();
  const byOldUrl = new Map();
  const lines = text.split(/\r?\n/);
  let inSection = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^#{2,3}\s/.test(line)) { inSection = /^#{2,3}\s.*(迁移执行结果|迁移清单)/.test(line); continue; }
    if (!inSection) continue;
    const m = MOVED_ROW.exec(line.trim());
    if (!m) continue;
    const id = m[1];
    const newUrl = (m[6] || '').trim();
    const p = parseUrl(newUrl);
    if (!p || !new RegExp('^/' + newDir + '/\\d+\\.html$', 'i').test(p.path)) continue;   // 新 URL 不在新栏目下＝不是本表口径，跳过
    const oldUrl = newUrl.replace('/' + newDir + '/', '/' + oldDir + '/');
    byId.set(id, { id, title: (m[2] || '').trim(), from: (m[3] || '').trim(), to: (m[4] || '').trim(), oldUrl, newUrl, line: i + 1 });
    byOldUrl.set(urlKey(oldUrl), byId.get(id));
  }
  if (!byId.size) errors.push(`映射表解析出 0 行（文件在，但表形变了或段落标题不再含「迁移执行结果/迁移清单」）：${path.relative(root, file).split(path.sep).join('/')}`);
  const expect = o.expectCount;
  if (Number.isFinite(expect) && byId.size !== expect && !errors.length) {
    errors.push(`映射表 ${byId.size} 行，与文档声明的 ${expect} 篇不符——要么表被删过行，要么段名变了`);
  }
  return { byId, byOldUrl, oldDir, newDir, count: byId.size, doc: file, errors };
}

/** 站内旧链接判据：host 命中站点 + 路径是 `<旧栏目>/<id>.html` + id 在迁移表里 ⇒ 这条链接指向已迁走的文章。 */
function classifySiteUrl(url, mapping, siteHost) {
  const p = parseUrl(url);
  if (!p) return { kind: 'external', host: (parseUrl(url) || {}).host || '' };
  if (siteHost && p.host !== String(siteHost).toLowerCase()) return { kind: 'external', host: p.host };
  const m = new RegExp('^/' + mapping.oldDir + '/(\\d+)\\.html$', 'i').exec(p.path);
  if (m) {
    const hit = mapping.byId.get(m[1]);
    if (hit) return { kind: 'migrated-old', host: p.host, id: m[1], suggest: hit.newUrl, title: hit.title };
    return { kind: 'old-dir-other', host: p.host, id: m[1] };
  }
  const n = new RegExp('^/' + mapping.newDir + '/(\\d+)\\.html$', 'i').exec(p.path);
  if (n) return { kind: 'new-ok', host: p.host, id: n[1] };
  return { kind: 'site-other', host: p.host };
}

/* ---------------------------------- CSV ---------------------------------- */

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** 写 CSV（带 BOM，Excel 打开中文不乱码——规范/Windows脚本与编码规范.md 的同一口径）。 */
function writeCsv(file, header, rows) {
  const body = [header.map(csvCell).join(',')].concat(rows.map((r) => header.map((h) => csvCell(r[h])).join(',')));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, '\uFEFF' + body.join('\r\n') + '\r\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

module.exports = {
  URL_RE, TRAIL, DEFAULT_EXTS, DEFAULT_SKIP_DIRS, DEFAULT_MAPPING_DOC,
  decodeEntities, extractUrls, urlKey, parseUrl, countUrls, parseHrefs, resolveHref,
  platformLabelMap, normalizePlatform, parseLinkTables, linksFromDoc, splitSections,
  walkTextFiles, readMigrationMapping, classifySiteUrl,
  csvCell, writeCsv,
};
