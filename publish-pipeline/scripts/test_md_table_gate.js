#!/usr/bin/env node
/**
 * test_md_table_gate.js —— 回归「正文残留 Markdown 表格」门禁（判据正本＝publish-pipeline/lib/md-table-gate.js）
 *
 * 为什么自带夹具：这条闸默认全绿等于什么都没验——正反用例都要有，**红的那几条必须真能红**
 *   （把 lib 里的正则改坏，这里就要 FAIL）。
 * 用法：runtime\\node\\node.exe publish-pipeline\\scripts\\test_md_table_gate.js   退码 0＝全绿
 */
'use strict';

const fs = require('fs');
const path = require('path');
const gate = require('../lib/md-table-gate.js');

const fails = [];
function check(label, cond, detail) {
  console.log((cond ? '  [OK]   ' : '  [FAIL] ') + label + (cond ? '' : '  ← ' + (detail || '')));
  if (!cond) fails.push(label);
}

console.log('== 正文残留 Markdown 表格门禁回归（正本：publish-pipeline/lib/md-table-gate.js）==');

// ---------- 判负面（这些必须红）----------
const cases = [
  ['三列表头行判负', '<p>| 环节 | 频率 | 动作 | 产出 |</p>', true],
  ['分隔行判负', '<p>| --- | --- | --- |</p>', true],
  ['表格粘在长段落中间也判负', '<p>先跑一轮巡检。<br />| 状态 | lastmod | 正文指纹 |<br />| --- | --- | --- |<br />| 静默改 | 没变 | 变了 |</p>', true],
  ['两个竖线的行文不误判', '<p>型号 A|B|C 三种规格都在这张页面里。</p>', false],
  ['行内代码里的示例不判负', '<p>写法形如 <code>| 列 | 列 |</code>，别直接用。</p>', false],
  ['代码块里的示例不判负', '<pre><code class="language-markdown">| a | b |\n| --- | --- |\n| c | d |\n</code></pre>', false],
  ['纯正文不判负', '<h2>一、开头是问题集</h2><p>单子第一行要写清楚：这次覆盖哪些问题。</p>', false],
];
for (const [label, html, shouldFail] of cases) {
  const why = gate.tableError(html);
  if (shouldFail) {
    check(label + '（判负）[实测口径]', !!why && why.indexOf('命中「') === 0, String(why));
  } else {
    check(label + '（放行）[实测口径]', why === null, String(why));
  }
}

// ---------- 命中数下限：证明探针真扫到了东西，不是空转 ----------
const expectFail = cases.filter((c) => c[2]).length;
const hitCount = cases.filter(([, h]) => gate.tableError(h) !== null).length;
check('判负用例命中数下限 ≥3 且＝应判负条数（实际 ' + hitCount + '/应 ' + expectFail + '）＝探针可达',
  hitCount >= 3 && hitCount === expectFail, 'got ' + hitCount + ' expect ' + expectFail);

// ---------- 现存载荷 0 误伤（1112 定：官网 10 篇＋GEO 成稿 4 家已入库，都不该被拦）----------
const payloadPath = path.join(__dirname, '..', '..', '产物库', '文档', '官网内容批次', 'website_content_20261112.json');
if (fs.existsSync(payloadPath)) {
  const list = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));
  const bad = (Array.isArray(list) ? list : []).filter((it) => gate.tableError(it.html)).map((it) => it.title);
  check('当日官网 payload 10 篇全放行（现存面 0 误伤）[实测口径]', bad.length === 0, bad.join(' / '));
} else {
  check('当日官网 payload 文件在位（缺文件＝这条断言不可达）[实测口径]', false, payloadPath);
}

console.log(fails.length ? '\n❌ 失败 ' + fails.length + ' 条' : '\n✅ 全部断言通过（表格门禁生效）');
process.exit(fails.length ? 1 : 0);
