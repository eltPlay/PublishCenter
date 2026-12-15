#!/usr/bin/env node
/**
 * md-table-gate.js —— 「正文残留 Markdown 表格」判据的**正本**（1112 用户定，方案 A 的 HTML 侧覆盖面）
 *
 * 为什么还要这一份：md2batch.py 的 md_to_html() 没有表格分支，`| 列 |` 与 `| --- |` 会被拼成
 *   一个 <p> 原样发出（1112 用户两处截图＝头条 7707040176337486386「六、行项表」、
 *   CSDN 170579984「七、巡检 SOP」）。md 侧的门禁＝md2batch.MD_TABLE_ROW_RE（按行判）。
 *   但 **GEO 后台成稿的 ```html 块、官网 payload 不走那个转换器**——它们是手写/脚本拼好的 HTML，
 *   粘进来的 Markdown 表格同样以纯文本露出竖线，而媒体单是花钱的、官网稿是客户门面，所以判据挪到导入端。
 *
 * 判据（与 md 侧同一口径的两个面：那边按行、这边按 HTML 文本）：
 *   ① 剥掉 <pre>/<code> 里的内容（教程稿展示 md 语法是合法的）；
 *   ② 出现分隔行 `| --- |`，或出现「三个竖线夹出的相邻单元格」`| a | b |` ⇒ 判负。
 *   只要求 3 个竖线成对，所以「型号 A|B|C」这种行文不误伤（只有 2 个竖线）。
 *
 * 用法：const gate = require('.../lib/md-table-gate'); const why = gate.tableError(html); if (why) throw …
 * 回归：runtime\\node\\node.exe publish-pipeline\\scripts\\test_md_table_gate.js（已挂 selfcheck）
 */
'use strict';

const CODE_BLOCK_RE = /<(pre|code)\b[^>]*>[\s\S]*?<\/\1>/gi;
const SEP_ROW_RE = /\|\s*:?-{3,}\s*\|/;
const CELL_ROW_RE = /\|[^|\n]{1,60}\|[^|\n]{1,60}\|/;

/** 剥掉代码块后的正文（代码块里出现 md 表格语法是合法示例） */
function stripCode(html) {
  return String(html || '').replace(CODE_BLOCK_RE, ' ');
}

/**
 * @param {string} html 正文（HTML 或 HTML 片段）
 * @returns {string|null} null＝通过；否则回一句可直接抄进报错的说明（含命中片段）
 */
function tableError(html) {
  const raw = String(html || '');
  if (!raw.includes('|')) return null;
  const body = stripCode(raw);
  const sep = SEP_ROW_RE.exec(body);
  const cells = CELL_ROW_RE.exec(body);
  const hit = sep || cells;
  if (!hit) return null;
  const total = (body.match(/\|/g) || []).length;
  const snippet = hit[0].replace(/\s+/g, ' ').slice(0, 46);
  return '命中「' + snippet + '」，全文竖线 ' + total + ' 个';
}

module.exports = { tableError, stripCode, SEP_ROW_RE, CELL_ROW_RE };
