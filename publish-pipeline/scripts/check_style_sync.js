// check_style_sync.js —— 平台写法「正本」完整性门禁
//
// 历史（为什么现在只剩一层）：
//   · 0916：各平台写法原先散在三处（正本 规范/各平台写法规范.md、派生册 平台改写风格规则.md、
//     generate.js 里硬编码的 PLATFORM_META/SOFTPUSH）靠人工「双向同步」，漂出过「两个七」重复编号、
//     速查表「发布方式」列失效、官网/博客园只在派生册里、平台只覆盖 9/15。于是改成「从正本读」，
//     并加了 A 层（两册平台清单逐项同序）来防派生册漂。
//   · 0917：用户删除素材包 `generate.js`（「企业知识库日新月异，留着过时的东西只增加维护难度」）后，
//     C 层（生成侧源码无硬编码）退役；随后**派生册也删除**（用户 0918 确认），A 层随之退役本层。
//     现在的本脚本＝**正本自身的完整性门禁**：结构（骨架节/编号/平台小节）+ 取数（lib/spec-book.js
//     每平台能取到 表一/表二/3.x 正文/话术）+ 名称一致性（正本平台名 == auth-manager/platforms.js 的 label）。
//     ⚠ 它**与"谁在读正本"无关**——正本缺一段，写稿的 agent 与任何解析方都会缺口径，故必须继续守着。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\check_style_sync.js [--selftest]
//   退出码 0 = 全绿；1 = 有问题（日志给出行号与修法）。--selftest 正反双向断言（条数以脚本打印为准）。
const fs = require('fs');
const path = require('path');
const PP = path.join(__dirname, '..');
const ROOT = path.join(PP, '..');
const MASTER = path.join(ROOT, '规范', '各平台写法规范.md');
const PLATFORMS_JS = path.join(PP, 'auth-manager', 'platforms.js');

// 正本骨架节（八节）。⚠ 骨架标记必须匹配到**真标题行**（^##/^###），不能用 text.includes——
//   0916 自测抓到：只要「本册目录」那行提到节名，includes 就能满足标记，
//   于是「整节被吃掉」照样绿。这正是「检查自己失效还印全绿」那类假绿的入口。
const MASTER_MARKS = ['配图穿插规则', '创作总纲', '改写核心原则', '全平台速查总表', '软推形态与最忌', '软广报备',
  '各平台写法详解', '软推落点话术模板', 'AI 标识', '硬性规格与机器校验', '验证与执行', '通用注意事项',
  '平台标题与图文写作方法论'];
// 1202 新增：九节的六个方法论小节一个都不能少（只挂主标题会被“删小节留标题”骗过）。
const METHOD_MARKS = ['标题公式库', '开头钩子', '结构模板', '配图形态', 'CTA / 落款分级', '热点借势'];

function hasHeading(text, mark) {
  // 1017：别名锚点节（标题里带「别名锚点」或「本节即正文」）**不算骨架节存在**。
  // 之前它能顶住：正本 470 行 `## 配图穿插规则（本节即正文…）` 让「一、配图穿插规则」整节被删也照样绿，
  // selftest「吃掉一节骨架必须红」9/10 就是被这条假绿抓出来的。与 0916 那条「不能用 text.includes」同源，
  // 只是换了形状回来：锚点是检索位、不是正文，正文没了就该红。
  return text.split(/\r?\n/).some((l) => /^#{2,3}\s/.test(l) && l.includes(mark)
    && !/别名锚点|本节即正文/.test(l));
}

// 平台清单解析：只认「### 3.<n> <平台名>」小节标题（三、各平台写法* 之下）
// 解析不出任何平台 = 结构变了，必须报错，**不许静默当成「没有平台」通过**
function platforms(text, label) {
  const out = [];
  text.split(/\r?\n/).forEach((l, i) => {
    const m = l.match(/^### 3\.(\d+)\s+(.+?)\s*$/);
    if (m) out.push({ n: Number(m[1]), name: m[2].replace(/（[^）]*）\s*$/, '').trim(), line: i + 1 });
  });
  if (!out.length) throw new Error(label + '：解析不出任何「### 3.x 平台」小节——结构已变，本检查无法判定（不许当成通过）');
  const nums = out.map((o) => o.n);
  const expect = out.map((_, i) => i + 1);
  if (nums.join(',') !== expect.join(',')) {
    throw new Error(label + '：平台小节编号不连续（应 3.1…3.' + out.length + '，实际 ' + nums.join(',') + '）');
  }
  return out;
}

function dupNumbers(text) {
  const seen = []; const dup = [];
  text.split(/\r?\n/).forEach((l) => {
    const m = l.match(/^## ([一二三四五六七八九十]+)、/);
    if (!m) return;
    if (seen.includes(m[1])) dup.push(m[1]); else seen.push(m[1]);
  });
  return { seen, dup };
}

// ── 正本体检：结构 + 取数 + 平台名一致
function checkSpecBook(masterText) {
  const problems = [];

  // A1 逐行解析平台小节（编号连续性在这里判定；解析不出即抛错）
  let mp;
  try { mp = platforms(masterText, '正本'); }
  catch (e) { return { problems: [e.message] }; }

  // A2 骨架节齐备（防「整节被吃掉」或改名）
  for (const k of MASTER_MARKS) if (!hasHeading(masterText, k)) problems.push(`正本缺骨架节标题「${k}」`);
  for (const k of METHOD_MARKS) if (!hasHeading(masterText, k)) problems.push(`正本缺方法论小节「${k}」（九节被删/改名）`);

  // A3 ## 级编号不重复
  const dm = dupNumbers(masterText);
  if (dm.dup.length) problems.push('正本 ## 级编号重复：' + dm.dup.join('、'));

  // A4 AI 标识口径：1214 用户最终口径「不是必填」⇒ 正本要写出现行 policy_note 原话。
  //    1203「正文不加」与 1202「必须含标准行」两代判据都作废——现行 mode=optional：出现/缺失都不拦。
  const rulesPath = path.join(PP, 'rules', 'platform-rules.json');
  let aiCfg = {};
  try { aiCfg = (JSON.parse(fs.readFileSync(rulesPath, 'utf8')).md2batch || {}).ai_label || {}; }
  catch (e) { problems.push('读不到 platform-rules.json 的 AI 标识口径：' + String(e.message).slice(0, 80)); }
  const aiPolicy = aiCfg.policy_note || '';
  if (!aiPolicy) problems.push('platform-rules.json 缺 md2batch.ai_label.policy_note（AI 标识现行口径的一句话正本）');
  else if (!masterText.includes(aiPolicy)) problems.push('正本缺 AI 标识现行口径原文：「' + aiPolicy + '」（正本＝platform-rules.json md2batch.ai_label.policy_note）');

  const sb = require(path.join(PP, 'lib', 'spec-book.js'));
  let book;
  try { book = sb.parseSpecBook(masterText); }
  catch (e) { return { problems: problems.concat(['正本解析失败（写稿口径取不到）：' + e.message]), mp }; }

  // B1 逐平台的取数完整性（parseSpecBook 已算好）
  problems.push(...book.problems);

  // B2 平台 key 集合与 auth-manager/platforms.js 一致
  let cfg;
  try { cfg = require(PLATFORMS_JS); }
  catch (e) { return { problems: problems.concat(['读不到 auth-manager/platforms.js：' + String(e.message).slice(0, 80)]), mp }; }
  const cfgKeys = Object.keys(cfg);
  const sbKeys = sb.PLATFORM_KEYS;
  const missInSb = cfgKeys.filter((k) => !sbKeys.includes(k));
  const extraInSb = sbKeys.filter((k) => !cfgKeys.includes(k));
  if (missInSb.length) problems.push('auth-manager 有、lib/spec-book.js 平台映射里没有：' + missInSb.join('、'));
  if (extraInSb.length) problems.push('lib/spec-book.js 平台映射里有、auth-manager 没有：' + extraInSb.join('、'));

  // B3 正本平台名 == platforms.js 的 label（正本改名后代码不跟改，取数会静默落空）
  for (const k of cfgKeys) {
    const label = cfg[k] && cfg[k].label;
    const want = sb.PLATFORMS[k] && sb.PLATFORMS[k].name;
    if (!want) continue;
    if (label && label !== want) problems.push(`平台名不一致：platforms.js 的 label「${label}」 vs 正本用的「${want}」（key=${k}）`);
  }

  // B4 非管线平台的"理由单"不能烂：正本里得真有这几节
  for (const name of Object.keys(sb.NON_PIPELINE)) {
    const hit = mp.some((o) => o.name.startsWith(name) || name.startsWith(o.name));
    if (!hit) problems.push(`NON_PIPELINE 里登记了「${name}」，但正本里已经找不到这个平台小节了（理由单过期）`);
  }

  // B5 每平台取到的东西非空
  for (const k of sbKeys) {
    const p = book.platforms[k];
    if (!p) { problems.push('正本里没解析出平台 ' + k); continue; }
    if (!p.total.tone) problems.push(`${p.name}：表一「调性」取空了`);
    if (!p.writing.titleSpec) problems.push(`${p.name}：表二「标题规范」取空了`);
    if (!p.section) problems.push(`${p.name}：3.x 写法正文取空了`);
    if (!p.softPush && !sb.NO_SOFTPUSH[k]) problems.push(`${p.name}：话术取空且不在无落款白名单里`);
  }

  return { problems, book, mp };
}

// ── 正反双向自测
function selftest() {
  const M = fs.readFileSync(MASTER, 'utf8');
  const aiPolicy = ((JSON.parse(fs.readFileSync(path.join(PP, 'rules', 'platform-rules.json'), 'utf8')).md2batch || {}).ai_label || {}).policy_note || '';
  const runBook = (m) => { try { return checkSpecBook(m).problems.length === 0; } catch (e) { return false; } };
  // 1017 重构：用例＝「变异函数 + 期望」，不再是各自套 runBook 的闭包。
  // 为什么：harness 得先在跑之前验一件事——**变异真的改到了字**。
  //   0918 就踩过（原用例把 0916 已改名的「## 二、平台速查」当靶子 ⇒ replace 空操作、正本原样 ⇒
  //   期望红却绿），注释当时写了「凡改一段文本再断言红的用例，都要保证被改的字符串真的存在」，
  //   但**一直没进代码**，所以 1017 又踩一次。现在由下面的空变异守卫兜住整类，不再靠后人读注释。
  const cases = [
    ['【正本】干净副本必须绿', (m) => m, true],
    ['【正本】吃掉一节骨架必须红', (m) => m.replace(/^## 一、配图穿插规则.*$/m, '## 一、换个名字'), false],
    ['【正本】## 编号重复必须红', (m) => m.replace(/^## 二、创作总纲/m, '## 一、创作总纲'), false],
    ['【正本】平台小节跳号必须报错（不许静默通过）', (m) => m.replace(/^### 3\.3 /m, '### 3.9 '), false],
    ['【正本】表头丢了「结尾落款」必须红', (m) => m.replace('| 平台 | 调性 | 字数 | 结尾落款 | 外链 | 配图 |', '| 平台 | 调性 | 字数 | 外链 | 配图 |'), false],
    ['【正本】表头丢了「标题规范」必须红', (m) => m.replace('| 平台 | 调性 | 标题规范 | 长度 | 结构 | 软推落点 |', '| 平台 | 调性 | 长度 | 结构 | 软推落点 |'), false],
    ['【正本】平台小节全丢必须红', (m) => m.replace(/^### 3\.\d+ /gm, '### X '), false],
    ['【正本】新增平台却没接管线必须红', (m) => m.replace('## 四、软推落点话术模板', '### 3.19 新平台甲\n\n- 内容\n\n## 四、软推落点话术模板'), false],
    ['【正本】模板 K 被删必须红', (m) => m.replace(/^### 模板 K（.*$/m, '### 模板 Z（改名）'), false],
    ['【正本】平台改名（与 platforms.js label 不一致）必须红', (m) => m.replace('| CSDN | 纯技术教程', '| CSDN改 | 纯技术教程'), false],
    ['【正本】吃掉九节方法论必须红', (m) => m.replace(/^## 九、平台标题与图文写作方法论.*$/m, '## 九、换个名字'), false],
    ['【正本】删 AI 标识现行口径必须红', (m) => m.split(aiPolicy).join(''), false],
  ];
  let pass = 0;
  for (const [label, mutate, wantGreen] of cases) {
    let mutated = null;
    try { mutated = mutate(M); } catch (e) { mutated = 'EX:' + e; }
    if (typeof mutated !== 'string') {
      console.log(`  ❌ ${label} → 变异函数没返回文本（${String(mutated).slice(0, 60)}）`);
      continue;
    }
    if (!wantGreen && mutated === M) {
      console.log(`  ❌ ${label} → 变异是空操作（被改的字面串/正则在正本里不存在）＝这条用例在测空气`);
      continue;
    }
    const green = runBook(mutated);
    const ok = green === wantGreen;
    if (ok) pass++;
    console.log(`  ${ok ? '✅' : '❌'} ${label} → ${green ? '绿' : '红'}（期望 ${wantGreen ? '绿' : '红'}）`);
  }
  console.log(`自测：${pass}/${cases.length}`);
  return pass === cases.length;
}

const args = process.argv.slice(2);
if (args.includes('--selftest')) {
  console.log('===== check_style_sync 正反双向自测 =====');
  process.exit(selftest() ? 0 : 1);
}

console.log('===== 平台写法正本体检（结构 + 取数 + 名称一致）=====');
const M = fs.readFileSync(MASTER, 'utf8');
let gen;
try { gen = checkSpecBook(M); } catch (e) { console.log('❌ 正本体检异常：' + e.message); process.exit(1); }
console.log(`正本 规范/各平台写法规范.md  ${Buffer.byteLength(M, 'utf8')} B，平台小节 ${gen.mp ? gen.mp.length : '?'} 个`);
if (gen.book) {
  const kb = Object.keys(gen.book.templates);
  console.log(`解析器 lib/spec-book.js：解析平台 ${Object.keys(gen.book.platforms).length} 个、话术模板 ${kb.join('/')}`);
}
const problems = gen.problems;
if (problems.length) {
  console.log('\n发现 ' + problems.length + ' 处问题：');
  for (const p of problems.slice(0, 20)) console.log('  ❌ ' + p);
  if (problems.length > 20) console.log('  …（还有 ' + (problems.length - 20) + ' 处，见上）');
  console.log('\n修法：口径只改 `规范/各平台写法规范.md`（该册是唯一权威，派生册已于 0918 删除）；平台 key/名称改动要同步 auth-manager/platforms.js 与 lib/spec-book.js。');
  process.exit(1);
}
console.log('\n✅ 骨架节齐备（' + MASTER_MARKS.length + ' 个标记）、## 编号无重复、平台小节编号连续（' + (gen.mp ? gen.mp.length : '?') + ' 个）');
console.log('✅ 平台名 == platforms.js label（' + (gen.book ? Object.keys(gen.book.platforms).length : '?') + ' 个）、每平台 表一/表二/3.x 正文/话术 都取到');
process.exit(0);
