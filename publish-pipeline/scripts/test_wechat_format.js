// 公众号通用排版格式一致性回归（0914 定稿，见 AGENTS.md「公众号通用排版格式」）
// 断言：1) md2batch.py 的 P/H2/H3 常量 == helpers.js 的 WX_* 常量（跨语言同步）
//       2) markdownToWechatHtml 与 md_to_html 对「独立成行 **小标题**」都产出**小标题档**块级标题、正文带排版、占位符留裸 token
//       3) 0922 撞样式守卫：「独立成行加粗」与 `##` 的样式**必须不同**（曾经两者套同一个 H2_STYLE，
//          用户反馈「大标题小标题一样大」——示例企业B 0922 公众号稿），且两档各自钉住数值
// 运行：node scripts/test_wechat_format.js   （全绿 exit0，任一失败 exit1）
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const H = require('../lib/helpers');
const PY = path.join(__dirname, '..', '..', 'runtime', 'python', 'python.exe');
const MD2BATCH = path.join(__dirname, 'md2batch.py');

let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; console.log('  ✅', name); } else { fail++; console.log('  ❌', name); } }

const SRC = fs.readFileSync(MD2BATCH, 'utf8');
function pyconst(n) { const m = SRC.match(new RegExp('^' + n + '\\s*=\\s*"([^"]*)"', 'm')); return m ? m[1] : null; }
console.log('[1] 跨语言常量一致性');
ok('P_STYLE == WX_P_STYLE', pyconst('P_STYLE') === H.WX_P_STYLE);
ok('H2_STYLE == WX_H2_STYLE', pyconst('H2_STYLE') === H.WX_H2_STYLE);
ok('H3_STYLE == WX_H3_STYLE', pyconst('H3_STYLE') === H.WX_H3_STYLE);

const MD = '开头第一段正文，讲个事实。\n\n**先说小标题。**\n\n第二段正文，这里有个**行内加粗**要保留。\n\n<!--IMG0-->\n\n## 二级标题\n\n结尾段。\n\n关于示例企业B，见下。';

// 0915 事故回归：`>` 引用行此前无任何处理 → 整段并进一个 <p>、`>` 被转义成 &gt; 漏进正文
// （公众号/百家号成稿出现『&gt; 关于这场巡演 &gt; &gt; 2026 年…』）。断言引用标记不外泄、
// 且 `> **关于示例企业B**` 剥完标记后落到块级小标题分支。
const MDQ = '开头段。\n\n> **关于示例企业B**\n>\n> 示例企业B，香港殿堂级歌手。\n';

// 取某个块级标题实际带上的 style 串（用于断言「两档必须不同」，比匹配常量更贴近渲染结果）
const styleOf = (html, text) => (html.match(new RegExp('style="([^"]*)"[^>]*>' + text)) || [])[1] || '';
const H3_BAR = 'border-left:3px solid #93c5fd';   // 小标题档
const H2_BAR = 'border-left:5px solid #2563eb';   // 大标题档

console.log('[2] markdownToWechatHtml（JS 回退路径）');
const js = H.markdownToWechatHtml(MD);
const jsBold = styleOf(js, '先说小标题'), jsH2 = styleOf(js, '二级标题');
ok('正文段带 justify+line-height:1.85', /text-align:justify/.test(js) && /line-height:1\.85/.test(js));
ok('独立成行 **小标题** → 小标题档(16px/浅蓝条)', jsBold.includes(H3_BAR) && /font-size:16px/.test(jsBold));
ok('## 二级标题 → 大标题档(20px/深蓝条)', jsH2.includes(H2_BAR) && /font-size:20px/.test(jsH2));
ok('⚠ 撞样式守卫：独立加粗的样式 != ## 的样式', !!jsBold && !!jsH2 && jsBold !== jsH2);
ok('小标题去尾句号(“先说小标题”非“先说小标题。”)', />先说小标题<\/p>/.test(js) || /先说小标题</.test(js));
ok('行内 **加粗** 保留为 <strong>', /<strong>行内加粗<\/strong>/.test(js));
ok('配图占位符留裸 <!--IMG0-->', /<!--IMG0-->/.test(js));
ok('## 二级标题 → 块级标题', /二级标题/.test(js));
ok('无首行缩进(不用 text-indent)', !/text-indent/.test(js));

console.log('[2b] 引用块（`>` 行）不外泄为字面符号');
const jsq = H.markdownToWechatHtml(MDQ);
ok('无转义 &gt; 漏进正文', !/&gt;/.test(jsq));
// 只看「剥掉 HTML 标签后的文本」——否则会把 <p style="…"> 的收尾尖括号误判成引用标记
ok('正文纯文本里无裸 > 引用标记', !/>/.test(jsq.replace(/<[^>]*>/g, '')));
ok('引用块内 **关于示例企业B** → 小标题档(浅蓝条)', jsq.includes(H3_BAR));
ok('引用块正文成为独立段落', /示例企业B，香港殿堂级歌手。/.test(jsq));

console.log('[3] md_to_html（md2batch 管线主路径）');
let pyOut = '';
try {
  pyOut = execFileSync(PY, ['-c',
    'import sys,io;sys.path.insert(0,r"%s");from md2batch import md_to_html;sys.stdout.buffer.write(md_to_html(sys.argv[1]).encode())'
    .replace('%s', path.join(__dirname)), MD
  ], { encoding: 'utf8' });
} catch (e) { console.log('  ⚠ md2batch 调用失败:', String(e.message).slice(0, 80)); }
ok('正文段带 justify+line-height:1.85', /text-align:justify/.test(pyOut) && /line-height:1\.85/.test(pyOut));
const pyBold = styleOf(pyOut, '先说小标题'), pyH2 = styleOf(pyOut, '二级标题');
ok('独立成行 **小标题** → 小标题档(16px/浅蓝条)', pyBold.includes(H3_BAR) && /font-size:16px/.test(pyBold));
ok('## 二级标题 → 大标题档(20px/深蓝条)', pyH2.includes(H2_BAR) && /font-size:20px/.test(pyH2));
ok('⚠ 撞样式守卫：独立加粗的样式 != ## 的样式', !!pyBold && !!pyH2 && pyBold !== pyH2);
ok('配图占位符留裸 <!--IMG0-->', /<!--IMG0-->/.test(pyOut));
ok('无首行缩进', !/text-indent/.test(pyOut));

let pyQ = '';
try {
  pyQ = execFileSync(PY, ['-c',
    'import sys,io;sys.path.insert(0,r"%s");from md2batch import md_to_html;sys.stdout.buffer.write(md_to_html(sys.argv[1]).encode())'
    .replace('%s', path.join(__dirname)), MDQ
  ], { encoding: 'utf8' });
} catch (e) { console.log('  ⚠ md2batch 引用块用例调用失败:', String(e.message).slice(0, 80)); }
ok('无转义 &gt; 漏进正文', !/&gt;/.test(pyQ));
ok('引用块内 **关于示例企业B** → 小标题档(浅蓝条)', pyQ.includes(H3_BAR));
ok('引用块正文成为独立段落', /示例企业B，香港殿堂级歌手。<\/p>/.test(pyQ));

console.log('[4] 图注行（1119：纯文本「示意图：」由渲染器统一套小字）');
ok('CAPTION_STYLE == WX_CAPTION_STYLE', pyconst('CAPTION_STYLE') === H.WX_CAPTION_STYLE);
const MD_CAP = '正文段。\n\n<!--IMG0-->\n\n示意图：AI 生成示意图，非本项目实景。';
const jsCap = H.markdownToWechatHtml(MD_CAP);
ok('JS 图注 → 12px/#999/居中', /font-size:12px/.test(jsCap) && /color:#999/.test(jsCap) && /text-align:center/.test(jsCap));
ok('JS 图注无字面 &lt;p', !/&lt;p/.test(jsCap));
let pyCap = '';
try {
  pyCap = execFileSync(PY, ['-c',
    'import sys,io;sys.path.insert(0,r"%s");from md2batch import md_to_html;sys.stdout.buffer.write(md_to_html(sys.argv[1]).encode())'
    .replace('%s', path.join(__dirname)), MD_CAP
  ], { encoding: 'utf8' });
} catch (e) { console.log('  ⚠ md2batch 图注用例调用失败:', String(e.message).slice(0, 80)); }
ok('py 图注 → 12px/#999/居中', /font-size:12px/.test(pyCap) && /color:#999/.test(pyCap) && /text-align:center/.test(pyCap));
ok('py 图注无字面 &lt;p', !/&lt;p/.test(pyCap));

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
