// lib/spec-book.js —— 平台写法「正本」读取器（唯一权威：规范/各平台写法规范.md）
//
// 为什么有它：素材包 `generate.js` 原先自带一份硬编码的 PLATFORM_META(9 平台) + SOFTPUSH，
// 与正本并列维护、必然漂（0916 查出的失效发布方式列、"两个七"、平台只覆盖 9/15 都是这么来的）。
// 用户 0916 定：**改成从正本读**。解析实现只有这一份，校验脚本（check_style_sync.js）复用同一个
// parseSpecBook()，避免"检查验的是另一套实现"。
//
// ⚠ **0917 起消费方只剩校验侧**：用户当日删除了素材包 `generate.js`
//   （原话「企业知识库日新月异，与其留着这么个过时的东西来增加维护难度不如删了」），
//   运行期已无人 require 本模块。它现在的价值 = `check_style_sync.js` 用它给**正本做完整性体检**
//   （每平台必须取到 表一/表二/3.x 正文/话术）——**别因为"没有运行时消费者"就把它删掉**：
//   删了正本的缺口就再没人拦（该脚本自测 14 例里有 6 例靠它报红）。
//
// ⚠ 静默降级防护（AGENTS.md 元规则）：任何一段解析出 0 条（表/模板/平台小节）都**抛错**，
//   绝不返回"空但看着正常"的结果；正本缺失也抛错。宁可显式报错，也不拿无规则的正文去写稿。
const fs = require('fs');
const path = require('path');

const MASTER_FILE = path.resolve(__dirname, '..', '..', '规范', '各平台写法规范.md');

// 发布管线平台 key ↔ 正本里的平台名（正本三、各平台写法详解的小节名以这个名为准）
const PLATFORMS = {
  weixin:      { name: '微信公众号' },
  csdn:        { name: 'CSDN' },
  sohu:        { name: '搜狐号' },
  baijiahao:   { name: '百家号' },
  zhihu:       { name: '知乎' },
  toutiao:     { name: '今日头条' },
  xiaohongshu: { name: '小红书' },
  bilibili:    { name: 'B站专栏' },
  netease:     { name: '网易号' },
  shunqi:      { name: '顺企网' },
  weibo:       { name: '微博' },
  kuaishou:    { name: '快手图文' },
  douyin:      { name: '抖音图文' },
  channels:    { name: '视频号图文' },
  yidian:      { name: '一点号' },
};
const PLATFORM_KEYS = Object.keys(PLATFORMS);

// 正本里有、但不走发布管线的平台——列出理由，好让"正本新增平台却没接进管线"能被校验抓到
const NON_PIPELINE = {
  '官网': '官网走 geo skill 流程二（GEO 官网）与 sites/official-site（示例企业A官网 example.com），不经发布管线',
  '博客园': '未接入发布管线（无适配器）',
};

// 话术模板：平台 key → 正本「四、软推落点话术模板」的模板编号
const TEMPLATE_OF = {
  csdn: 'A', zhihu: 'B', weixin: 'C',
  baijiahao: 'E', toutiao: 'F', sohu: 'G', netease: 'H',
  xiaohongshu: 'I', shunqi: 'J',
  yidian: 'K', weibo: 'K',
};
// 正本写明「无落款/不带公司名」的平台——这些平台 softPush 就该是空串，不是漏配
const NO_SOFTPUSH = {
  bilibili: '正本 3.12：落款建议不带公司名与官网',
  kuaishou: '正本 3.15：无落款',
  douyin: '正本 3.16：无落款',
  channels: '正本 3.17：自然收尾，可引导关注',
};
// 正本里没有平台归属、留作新资讯平台默认的通用模板
const GENERIC_TEMPLATES = {
  D: '通用资讯通稿（明牌介绍）——百家/搜狐/头条/网易各有实战变体（模板 E/F/G/H），此条留作新资讯平台接入时的默认',
};

const normName = (s) => String(s).replace(/\*\*/g, '').replace(/[（(].*$/, '').replace(/\s+/g, '').trim();
const cells = (line) => line.split('|').slice(1, -1).map((c) => c.trim());

// 收集所有 markdown 表格：[{ header:[], rows:[[]] }]
function parseTables(lines) {
  const tables = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\|/.test(lines[i]) || !/^\|[\s:|-]+\|$/.test(lines[i + 1] || '')) continue;
    const header = cells(lines[i]);
    const rows = [];
    let j = i + 2;
    for (; j < lines.length && /^\|/.test(lines[j]); j++) rows.push(cells(lines[j]));
    tables.push({ header, rows, line: i + 1 });
    i = j - 1;
  }
  return tables;
}

// 按平台名从一张表里取行：**精确匹配**（归一化后全等），命中 0 或 >1 都算问题。
// ⚠ 故意不做前缀兜底：0916 自测抓到，前缀匹配会让「CSDN」被改名成「CSDN改」仍能命中——
//   那就等于静默容忍改名，而这正是要抓的漂移。真正的变体（顺企网(B2B)、官网（geo.example.com）、
//   视频号图文（微信生态））靠 normName 剥离尾部括号后本来就能精确命中。
function rowFor(table, name) {
  if (!table) return { problem: '正本里找不到这张表' };
  const want = normName(name);
  const eq = table.rows.filter((r) => normName(r[0]) === want);
  if (eq.length === 1) return { row: eq[0] };
  if (eq.length > 1) return { problem: `表里「${name}」匹配到 ${eq.length} 行，无法判定用哪行` };
  return { problem: `表里找不到平台「${name}」（精确匹配 0 行；改名/改表头都要同步 lib/spec-book.js 的映射）` };
}

// 从「标题规范」文本里取字数上限（尽力而为，取不到就 null——不猜、不编）
function titleMaxOf(titleSpec) {
  if (!titleSpec) return null;
  const t = titleSpec.replace(/\*\*/g, '');
  const nums = [];
  const re = /(?:≤|不超过|至多|最多|上限)\s*(\d+)|(\d+)\s*[-–~至]\s*(\d+)|(\d+)\s*字/g;
  let m;
  while ((m = re.exec(t))) {
    if (m[1]) nums.push(Number(m[1]));
    else if (m[2] && m[3]) nums.push(Number(m[3]));
    else if (m[4]) nums.push(Number(m[4]));
  }
  return nums.length ? Math.max(...nums) : null;
}

// 纯函数：解析正本文本（可直接喂测试用副本）
function parseSpecBook(text) {
  const lines = String(text).split(/\r?\n/);
  const problems = [];
  const fail = (msg) => { throw new Error('正本解析失败（' + MASTER_FILE + '）：' + msg); };

  const tables = parseTables(lines);
  const totalTable = tables.find((t) => t.header.includes('结尾落款'));
  const writingTable = tables.find((t) => t.header.includes('标题规范'));
  if (!totalTable) fail('找不到「表一：发布向总表」（表头应含「结尾落款」）');
  if (!writingTable) fail('找不到「表二：写作向速查」（表头应含「标题规范」）');

  // 三、各平台写法详解 下的 ### 3.x 小节
  const sections = {};
  let inSec3 = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^## /.test(l)) inSec3 = /^## 三、/.test(l);
    if (!inSec3) continue;
    const m = l.match(/^### 3\.(\d+)\s+(.+?)\s*$/);
    if (!m) continue;
    const ref = '3.' + m[1];
    const title = m[2];
    const body = [];
    for (let k = i + 1; k < lines.length && !/^#{2,3}\s/.test(lines[k]); k++) body.push(lines[k]);
    while (body.length && !body[0].trim()) body.shift();
    while (body.length && !body[body.length - 1].trim()) body.pop();
    sections[normName(title)] = { ref, title, body: body.join('\n') };
  }
  if (!Object.keys(sections).length) fail('「三、各平台写法详解」下一节都没解析出来（小节标题应是 ### 3.x <平台名>）');

  // 四、软推落点话术模板 下的 ### 模板 X（…）
  const templates = {};
  let inSec4 = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^## /.test(l)) inSec4 = /^## 四、/.test(l);
    if (!inSec4) continue;
    const m = l.match(/^### 模板\s+([A-Z])\s*[（(](.+?)[）)]\s*$/);
    if (!m) continue;
    const body = [];
    for (let k = i + 1; k < lines.length && !/^#{2,3}\s/.test(lines[k]); k++) body.push(lines[k]);
    // 归一化两步：①去掉引用标记 `> `（模板在正本里是引用块）②去掉成对的反引号（URL 在正本里写作
    // `http://geo.example.com/`，但这段文字是**要落进文章正文的**，留着反引号会让稿子里出现 md 代码标记）
    const text = body
      .map((x) => x.replace(/^>\s?/, '').replace(/`([^`]+)`/g, '$1').trim())
      .filter((x) => x.length)
      .join('\n');
    templates[m[1]] = { label: m[2], text };
  }
  if (!Object.keys(templates).length) fail('「四、软推落点话术模板」下一个模板都没解析出来（标题应是 ### 模板 X（…））');

  // 逐平台汇总
  const platforms = {};
  for (const [key, def] of Object.entries(PLATFORMS)) {
    const want = normName(def.name);
    // 精确匹配（同样不做前缀兜底，理由见 rowFor 上方注释）
    const secEntry = Object.entries(sections).find(([n]) => n === want);
    const total = rowFor(totalTable, def.name);
    const writing = rowFor(writingTable, def.name);
    const tplLetter = TEMPLATE_OF[key];
    const tpl = tplLetter ? templates[tplLetter] : null;
    const mine = [];
    if (!secEntry) mine.push('正本三节里没有「' + def.name + '」的写法小节');
    if (total.problem) mine.push(total.problem);
    if (writing.problem) mine.push(writing.problem);
    if (tplLetter && !tpl) mine.push('正本四节里没有模板 ' + tplLetter);
    if (!tplLetter && !NO_SOFTPUSH[key]) mine.push('既没配话术模板、也不在 NO_SOFTPUSH 白名单里');

    const [, sec] = secEntry || [];
    const t = total.row || [];
    const w = writing.row || [];
    platforms[key] = {
      key,
      name: def.name,
      sectionRef: sec ? sec.ref : null,
      section: sec ? sec.body : '',
      total: { tone: t[1] || '', len: t[2] || '', footer: t[3] || '', link: t[4] || '', images: t[5] || '' },
      writing: { tone: w[1] || '', titleSpec: w[2] || '', len: w[3] || '', structure: w[4] || '', softPushSpot: w[5] || '' },
      softPush: NO_SOFTPUSH[key] ? '' : (tpl ? tpl.text : ''),
      softPushRef: NO_SOFTPUSH[key] ? ('（无话术模板：' + NO_SOFTPUSH[key] + '）') : (tplLetter ? '模板 ' + tplLetter : ''),
      titleMax: titleMaxOf(w[2]),
      problems: mine,
    };
    problems.push(...mine.map((m) => def.name + '：' + m));
  }

  // 正本里有小节、却既不在管线平台里、也不在 NON_PIPELINE 里的 → 记问题（新增平台忘了接管线）
  for (const [n, sec] of Object.entries(sections)) {
    const isPipe = Object.values(PLATFORMS).some((d) => normName(d.name) === n);
    const isNon = Object.keys(NON_PIPELINE).some((k) => normName(k) === n);
    const isShared = /^百家号/.test(n);   // 「3.7 百家号 · 搜狐号 · 今日头条（资讯类通稿共用写法）」这类共用节
    if (!isPipe && !isNon && !isShared) problems.push('正本新增了平台小节「' + sec.title + '」（' + sec.ref + '），但本文件的 PLATFORMS 映射里没有它——要么接到 PLATFORMS、要么登记进 NON_PIPELINE'
      + '（0920 订正：这条原先写着「generate.js 的平台映射」，那个消费方 0917 已删，别再让人去翻不存在的文件）');
  }
  for (const l of Object.keys(TEMPLATE_OF)) {
    const letter = TEMPLATE_OF[l];
    if (l === 'yidian' && letter === 'K') continue;
    if (!templates[letter]) problems.push('TEMPLATE_OF.' + l + ' 指向的模板 ' + letter + ' 不在正本四节里');
  }
  for (const letter of Object.keys(templates)) {
    const used = Object.values(TEMPLATE_OF).includes(letter) || GENERIC_TEMPLATES[letter];
    if (!used) problems.push('正本模板 ' + letter + ' 没有被任何平台引用，也没登记进 GENERIC_TEMPLATES');
  }

  return {
    source: MASTER_FILE,
    platforms,
    nonPipeline: NON_PIPELINE,
    templates,
    tables: { total: totalTable, writing: writingTable },
    problems,
    bytes: Buffer.byteLength(String(text), 'utf8'),
  };
}

// 带 mtime 缓存的加载器：正本被编辑后无需重启服务即可生效
let cache = null;
function loadSpecBook() {
  let st;
  try { st = fs.statSync(MASTER_FILE); }
  catch (e) { throw new Error('读不到正本 ' + MASTER_FILE + '：' + e.message); }
  if (cache && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.book;
  const text = fs.readFileSync(MASTER_FILE, 'utf8');
  const book = parseSpecBook(text);
  cache = { mtimeMs: st.mtimeMs, size: st.size, book };
  return book;
}

module.exports = {
  MASTER_FILE, PLATFORMS, PLATFORM_KEYS, NON_PIPELINE, TEMPLATE_OF, NO_SOFTPUSH, GENERIC_TEMPLATES,
  parseSpecBook, loadSpecBook, titleMaxOf,
};
