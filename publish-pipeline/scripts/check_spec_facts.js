#!/usr/bin/env node
// check_spec_facts.js —— 写法册「六、各平台硬性规格与机器校验一览」表 vs md2batch.py 的 PLATFORM_LIMITS
//
// 为什么要有这道门（1126）：
//   同一个规格（小红书标题 20 / 正文 1000 等）在 2.2 表一、2.2 表二、3.x 小节、六节表、
//   md2batch.py 的 PLATFORM_LIMITS、check_draft_spec.py 的 CHARS 里各存一份，全靠人同步。
//   值目前一致，但只靠 check_doc_refs 的 3 个探针，改一处忘一处不会响。
//   本脚本钉住最直接的一对：**六节表自称「机器校验的阈值」，就必须等于机器实现的值**。
//
// 判据方向（关键）：阈值**不写在脚本里**，全部从 PLATFORM_LIMITS 读出来，再去六节表找
//   「标题 ≤20 字」这类片段；找不到＝文档与代码不一致（或文档句式漂到无法解析）。
//   MAP 只写「文档平台名 ↔ 代码 key」的映射，NO_LIMITS 只登记明确不设阈值的行。
//   新增阈值平台：加 MAP 一行 + 在 fragments() 加该平台的句式模板（数字仍从代码取）。
//
// 1202 增：同时校验 platform-rules.json 的 hub_preflight 与 md2batch 视图（短体阈值/标题开关/
//   顺企价格词/平台特色门），防止「md2batch 拦、Hub 放行」的短体缺口再次出现。
//
// --selftest：正反双向变体（文档/代码/Hub 三面），证明每个判据都能红（不跑的检查不是检查）。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const MASTER = path.join(ROOT, '规范', '各平台写法规范.md');
const LIMITS = path.join(ROOT, 'publish-pipeline', 'scripts', 'md2batch.py');
// 1202 兼容共享契约包：平台阈值已迁到 rules/platform-rules.json 的 md2batch.limits，
// md2batch.py 只剩 `PLATFORM_LIMITS = M2B_RULES["platform_limits"]` 的读取口。
const SHARED_RULES = path.join(ROOT, 'publish-pipeline', 'rules', 'platform-rules.json');

const SECTION = '## 六、各平台硬性规格与机器校验一览';

// 六节表里明确「不设阈值 / 非字数」的行：不参与「文档有、代码无」的反向判负。
// 知乎有 1800 下限，但走 zhihu_ai_trace_check（不在 PLATFORM_LIMITS），由 1z 单独钉。
const NO_LIMITS = new Set(['知乎', '一点号', '今日头条', '全平台']);

// 文档平台名 ↔ PLATFORM_LIMITS key（只写映射，不写数字）
const MAP = [
  { doc: '百家号', key: 'baijiahao' },
  { doc: '网易号', key: 'netease' },
  { doc: '小红书', key: 'xiaohongshu' },
  { doc: '抖音图文', key: 'douyin' },
  { doc: '快手图文', key: 'kuaishou' },
  { doc: '视频号图文', key: 'channels' },
  { doc: '微博', key: 'weibo' },
];

function fromObject(obj) {
  const out = {};
  for (const [key, v] of Object.entries(obj || {})) {
    if (!v || typeof v !== 'object') continue;
    const num = (name) => (Number.isFinite(Number(v[name])) ? Number(v[name]) : null);
    out[key] = {
      title_min: num('title_min'),
      title_max: num('title_max'),
      body_max: num('body_max'),
      body_safe: num('body_safe'),
      image_max: num('image_max'),
      title_no_period: v.title_no_period === undefined ? undefined : Boolean(v.title_no_period),
      title_no_emoji: v.title_no_emoji === undefined ? undefined : Boolean(v.title_no_emoji),
    };
  }
  return out;
}
function parseLimits(src) {
  const start = src.indexOf('PLATFORM_LIMITS = {');
  if (start < 0) {
    // 1202 共享契约包：md2batch.py 不再内联字面量，读 rules/platform-rules.json。
    if (!fs.existsSync(SHARED_RULES)) throw new Error('md2batch.py 找不到 PLATFORM_LIMITS，且共享正本不存在：' + SHARED_RULES);
    const j = JSON.parse(fs.readFileSync(SHARED_RULES, 'utf8'));
    const limits = j && j.md2batch && j.md2batch.limits;
    if (!limits || typeof limits !== 'object') throw new Error('共享正本缺 md2batch.limits：' + SHARED_RULES);
    return fromObject(limits);
  }
  const end = src.indexOf('\n}', start);
  if (end < 0) throw new Error('PLATFORM_LIMITS 块没有闭合');
  const body = src.slice(start, end);
  const out = {};
  for (const m of body.matchAll(/"([a-z0-9_]+)":\s*\{([^}]*)\}/g)) {
    const key = m[1];
    const inner = m[2];
    const num = (name) => {
      const r = new RegExp('"?' + name + '"?\\s*:\\s*(\\d+)').exec(inner);
      return r ? Number(r[1]) : null;
    };
    const bool = (name) => {
      const r = new RegExp('"?' + name + '"?\\s*:\\s*(true|false)').exec(inner);
      return r ? r[1] === 'true' : undefined;
    };
    out[key] = {
      title_min: num('title_min'),
      title_max: num('title_max'),
      body_max: num('body_max'),
      body_safe: num('body_safe'),
      image_max: num('image_max'),
      title_no_period: bool('title_no_period'),
      title_no_emoji: bool('title_no_emoji'),
    };
  }
  return out;
}

function sectionBlock(md) {
  const i = md.indexOf(SECTION);
  if (i < 0) throw new Error('写法册找不到六节标题「' + SECTION + '」');
  const rest = md.slice(i + SECTION.length);
  const j = rest.indexOf('\n## ');
  return j < 0 ? rest : rest.slice(0, j);
}

function parseTable(block) {
  const rows = [];
  for (const line of block.split(/\r?\n/)) {
    if (!/^\|/.test(line)) continue;
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length < 4) continue;
    const name = cells[1];
    if (!name || name === '平台' || /^:?-+:?$/.test(name)) continue;
    rows.push({ name, rule: cells[2] });
  }
  return rows;
}

// 每个平台在文档里必须出现的片段；数字全部来自 PLATFORM_LIMITS
function fragments(doc, lim) {
  switch (doc) {
    case '百家号':
      return ['标题 ' + lim.title_min + '–' + lim.title_max + ' 字'];
    case '网易号':
      return ['标题 ≥' + lim.title_min + ' 字', '不以句号结尾', '无 emoji'];
    case '小红书':
      return ['标题 ≤' + lim.title_max + ' 字', '正文 ≤' + lim.body_max + ' 字'];
    case '抖音图文':
      return ['标题 ≤' + lim.title_max + ' 字', '正文 ≤' + lim.body_max + ' 字', '图 ≤' + lim.image_max + ' 张'];
    case '快手图文':
      return ['标题×2+正文 ≤' + lim.body_max, '超 ' + lim.body_safe + ' 报 warn'];
    case '视频号图文':
      return ['标题 ≤' + lim.title_max + ' 字', '描述 ≤' + lim.body_max + ' 字符'];
    case '微博':
      return ['正文 ≤' + lim.body_max + ' 字'];
    default:
      return [];
  }
}

function check(limitsSrc, md) {
  const problems = [];
  const lim = parseLimits(limitsSrc);
  const rows = parseTable(sectionBlock(md));
  const byName = new Map(rows.map((r) => [r.name, r]));

  for (const { doc, key } of MAP) {
    const l = lim[key];
    if (!l) {
      problems.push('PLATFORM_LIMITS 缺 ' + key + '（六节表「' + doc + '」行要求有阈值）');
      continue;
    }
    const row = byName.get(doc);
    if (!row) {
      problems.push('六节表缺「' + doc + '」行');
      continue;
    }
    for (const frag of fragments(doc, l)) {
      if (!row.rule.includes(frag)) {
        problems.push('「' + doc + '」行缺「' + frag + '」（PLATFORM_LIMITS 现值 ' + JSON.stringify(l) + '）');
      }
    }
  }

  for (const key of Object.keys(lim)) {
    if (!MAP.some((m) => m.key === key)) {
      problems.push('PLATFORM_LIMITS 新增 ' + key + '，六节表与 MAP 都未登记');
    }
  }
  for (const row of rows) {
    if (NO_LIMITS.has(row.name)) continue;
    if (!MAP.some((m) => m.doc === row.name)) {
      problems.push('六节表新增「' + row.name + '」行：是阈值平台就加 MAP 一行 + fragments 模板；不校就加 NO_LIMITS 白名单');
    }
  }
  return { problems, lim, rows };
}

function readReal() {
  return {
    limits: fs.readFileSync(LIMITS, 'utf8'),
    md: fs.readFileSync(MASTER, 'utf8'),
  };
}

function readRules() {
  return JSON.parse(fs.readFileSync(SHARED_RULES, 'utf8'));
}

// 1202：Hub 预检与 legacy 共用同一份 JSON，但字段是两套视图。这里钉住「两边都声明的阈值必须相等」，
// 防止再次出现「md2batch 拦、Hub 放行」的短体缺口（抖音/快手/微博/视频号/百家/网易曾全中）。
function checkHub(limits, rules) {
  const problems = [];
  const platforms = rules.platforms || {};
  let checked = 0;
  for (const [key, lim] of Object.entries(limits)) {
    const hub = platforms[key] && platforms[key].hub_preflight;
    if (!hub) continue;
    const pairs = [
      ['title_min', 'titleMin'],
      ['title_max', 'titleMax'],
      ['body_max', 'bodyMax'],
      ['image_max', 'imageMax'],
    ];
    for (const [docKey, hubKey] of pairs) {
      if (lim[docKey] === null || lim[docKey] === undefined) continue;
      if (hub[hubKey] === undefined) continue;
      checked++;
      if (Number(lim[docKey]) !== Number(hub[hubKey])) {
        problems.push(`Hub 与 legacy 阈值不一致：${key}.${hubKey}=${hub[hubKey]} vs md2batch.limits.${docKey}=${lim[docKey]}`);
      }
    }
    const flags = [['title_no_period', 'titleNoPeriod'], ['title_no_emoji', 'titleNoEmoji']];
    for (const [docKey, hubKey] of flags) {
      if (lim[docKey] === undefined || hub[hubKey] === undefined) continue;
      checked++;
      if (Boolean(lim[docKey]) !== Boolean(hub[hubKey])) {
        problems.push(`Hub 与 legacy 开关不一致：${key}.${hubKey}=${hub[hubKey]} vs md2batch.limits.${docKey}=${lim[docKey]}`);
      }
    }
  }
  // 顺企价格词：Hub 必须与词库正本同串（1125 实测「收费」6/6 被拒；Hub 曾漏掉它）。
  const sq = platforms.shunqi && platforms.shunqi.hub_preflight;
  const price = rules.rule_library && rules.rule_library.SHUNQI_TITLE_PRICE;
  if (sq && price && sq.titlePricePattern !== price.pattern) {
    problems.push(`Hub 顺企 titlePricePattern 与词库 SHUNQI_TITLE_PRICE 不一致：${sq.titlePricePattern} vs ${price.pattern}`);
  }
  // 平台特色门：Hub 若声明，必须逐字等于 md2batch 视图的正本串。
  const m2b = rules.md2batch || {};
  const pairs2 = [
    ['yidian', 'titleSpecialPattern', m2b.yidian && m2b.yidian.title_special_pattern, 'md2batch.yidian.title_special_pattern'],
    ['toutiao', 'titleTabooPattern', m2b.toutiao_title_taboo_pattern, 'md2batch.toutiao_title_taboo_pattern'],
    ['zhihu', 'titleTabooPattern', m2b.zhihu_title_taboo_pattern, 'md2batch.zhihu_title_taboo_pattern'],
  ];
  for (const [key, field, want, label] of pairs2) {
    const got = platforms[key] && platforms[key].hub_preflight && platforms[key].hub_preflight[field];
    if (got !== undefined && got !== want) problems.push(`Hub ${key}.${field} 与 ${label} 不一致`);
  }
  return { problems, checked };
}

function patchLimits(src, key, fn) {
  const startKey = '"' + key + '": {';
  const i = src.indexOf(startKey);
  if (i < 0) throw new Error('selftest: 找不到 ' + key);
  const end = src.indexOf('}', i);
  const block = src.slice(i, end + 1);
  const next = fn(block);
  if (next === block) throw new Error('selftest: ' + key + ' 变体没有改动');
  return src.slice(0, i) + next + src.slice(end + 1);
}

function addTopLevelKey(src, line) {
  const start = src.indexOf('PLATFORM_LIMITS = {');
  const end = src.indexOf('\n}', start);
  if (start < 0 || end < 0) throw new Error('selftest: PLATFORM_LIMITS 块定位失败');
  return src.slice(0, end) + '\n    ' + line + ',' + src.slice(end);
}

function patchSection(md, fn) {
  const i = md.indexOf(SECTION);
  const rest = md.slice(i + SECTION.length);
  const j = rest.indexOf('\n## ');
  const block = j < 0 ? rest : rest.slice(0, j);
  const next = fn(block);
  if (next === block) throw new Error('selftest: 六节变体没有改动');
  return md.slice(0, i + SECTION.length) + next + (j < 0 ? '' : rest.slice(j));
}

function literalFromLimits(lim) {
  const rows = Object.entries(lim).map(([k, v]) => `  "${k}": { "title_min": ${v.title_min}, "title_max": ${v.title_max}, "body_max": ${v.body_max}, "body_safe": ${v.body_safe}, "image_max": ${v.image_max}, "title_no_period": ${Boolean(v.title_no_period)}, "title_no_emoji": ${Boolean(v.title_no_emoji)} },`);
  return 'PLATFORM_LIMITS = {\n' + rows.join('\n') + '\n}';
}

function runSelftest() {
  const base = readReal();
  // 1202：真实 md2batch.py 可能已改成读共享 JSON；夹具需要一份可 patch 的字面量。
  if (!base.limits.includes('PLATFORM_LIMITS = {')) {
    base.limits = literalFromLimits(parseLimits(base.limits));
  }
  const results = [];
  const t = (name, limitsSrc, md, wantRed) => {
    const { problems } = check(limitsSrc, md);
    const red = problems.length > 0;
    results.push({ name, ok: red === wantRed, detail: problems[0] || '' });
  };

  // 1) 干净副本必须绿
  t('干净副本必须绿', base.limits, base.md, false);

  // 2) 代码改值、文档没改 → 红
  t('小红书 body_max 1000→1200 必须红', patchLimits(base.limits, 'xiaohongshu', (b) => b.replace('"body_max": 1000', '"body_max": 1200')), base.md, true);

  // 3) 文档改值、代码没改 → 红
  t('微博文档 2000→2200 必须红', base.limits, patchSection(base.md, (b) => b.replace('正文 ≤2000 字', '正文 ≤2200 字')), true);

  // 4) 文档删掉一行 → 红
  t('六节表删抖音行必须红', base.limits, patchSection(base.md, (b) => b.replace(/^\| 抖音图文 \|.*(?:\r?\n)/m, '')), true);

  // 5) 代码新增 key、文档没登记 → 红（插在 PLATFORM_LIMITS 顶层，不能塞进已有条目）
  t('PLATFORM_LIMITS 新增 fake 必须红', addTopLevelKey(base.limits, '"fake": { "body_max": 999, "src": "selftest" }'), base.md, true);

  // 6) 文档新增平台、代码没登记 → 红
  t('六节表新增假平台必须红', base.limits, patchSection(base.md, (b) => b + '\n| 假平台 | 正文 ≤100 字 | 测试 |\n'), true);

  let pass = 0;
  console.log('===== check_spec_facts 正反双向自测 =====');
  for (const r of results) {
    console.log('  ' + (r.ok ? '✅' : '❌') + ' ' + r.name + (r.ok ? '' : ' → 实际' + (r.detail ? '：' + r.detail : '未报红')));
    if (r.ok) pass++;
  }
  // 1202：Hub 对齐判据也必须能红（干净副本绿 / 改值红 / 漏收费红）
  const hubBase = readRules();
  const limBase = parseLimits(base.limits);
  const hubCases = [
    ['Hub 干净副本必须绿', (r) => {}, false],
    ['Hub 抖音 titleMax 改 99 必须红', (r) => { r.platforms.douyin.hub_preflight.titleMax = 99; }, true],
    ['Hub 抖音 imageMax 改 11 必须红', (r) => { r.platforms.douyin.hub_preflight.imageMax = 11; }, true],
    ['Hub 顺企价格词漏「收费」必须红', (r) => { r.platforms.shunqi.hub_preflight.titlePricePattern = '报价|价格|费用|多少钱'; }, true],
    ['Hub 网易 titleNoEmoji 改 false 必须红', (r) => { r.platforms.netease.hub_preflight.titleNoEmoji = false; }, true],
  ];
  let hubPass = 0;
  for (const [name, mutate, wantRed] of hubCases) {
    const r = JSON.parse(JSON.stringify(hubBase));
    mutate(r);
    const probs = checkHub(limBase, r).problems;
    const red = probs.length > 0;
    const ok = red === wantRed;
    if (ok) hubPass++;
    console.log('  ' + (ok ? '✅' : '❌') + ' ' + name + (ok ? '' : ' → 实际' + (red ? '红：' + probs[0] : '绿')));
  }
  console.log('Hub 对齐自测：' + hubPass + '/' + hubCases.length);
  process.exit(pass === results.length && hubPass === hubCases.length ? 0 : 1);
}

function main() {
  if (process.argv.includes('--selftest')) return runSelftest();

  const { limits, md } = readReal();
  const rules = readRules();
  const doc = check(limits, md);
  const lim = doc.lim;
  const rows = doc.rows;
  const hub = checkHub(lim, rules);
  const problems = doc.problems.concat(hub.problems);
  console.log('===== 写法册阈值 vs 机器实现（check_spec_facts）=====');
  console.log('六节表 ' + rows.length + ' 行（其中阈值平台 ' + MAP.length + ' 个）；PLATFORM_LIMITS ' + Object.keys(lim).length + ' 条；Hub 对照字段 ' + hub.checked + ' 项');
  if (problems.length) {
    for (const p of problems) console.log('❌ ' + p);
    console.log('\n判负：文档阈值与机器实现不一致。改法＝先定哪个是真值（一般以 md2batch.py 为准），再同步另一侧；' +
      '新增阈值平台＝MAP 加一行 + fragments 加句式模板；不校的平台加 NO_LIMITS 白名单。');
    process.exit(1);
  }
  for (const { doc, key } of MAP) console.log('✅ ' + doc + '（' + key + '）：' + JSON.stringify(lim[key]));
  console.log('✅ Hub 预检：短体阈值与 legacy 一致（' + hub.checked + ' 项），顺企价格词/特色门与正本一致');
  console.log('OK：' + MAP.length + '/' + MAP.length + ' 一致');
}

main();