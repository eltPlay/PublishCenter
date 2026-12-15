// test-pace.js —— 「发布节奏判据」的回归测试（1013 立，配套 publish-pipeline/lib/pace.js）
//
// 为什么要有：篇间间隔、blocked 是否重投、单轮篇数上限三条，1013 之前只活在 index.js 的行内
// 表达式里——没有测试、没有按平台调的口子，也没有任何断言防止它被改回去。1013 实测把产能账算清了：
//   顺企网每篇浏览器工作 p50＝196 秒、篇间休息 1-2 分钟（均值 90 秒）＝31% 是纯等待；
//   同日 blocked 重投 16 次 × 228 秒全部无效（1009/1013 两天，靠改词才过）。
// 本测试钉住六件事：
//   ① 顺企网按平台覆盖生效（30-60 秒），其余平台仍走全局 1-2 分钟（改动不外溢）
//   ② gapMs 恒落在解析出的区间内（含 rnd=0 / 0.5 / 1 三个端点）
//   ③ 非法覆盖（负数、max<min、字符串）一律回退全局，绝不静默变成 0 秒
//   ④ blocked 终态只对显式打标记的平台生效，done/needs-login 不受影响
//   ⑤ --max-items 解析：缺省＝0（不限）、非法＝0 且把原值报回来
//   ⑥ 接线存在性：index.js 真的走 pace（旧行内表达式消失）、config.json 顺企块仍在、
//      客户机任务书第 5 步的「节奏行」与代码同批（描述漂移铁律）
//   ⑦ --selftest 用变异体逐条证明上面每条**能红**（永不判负的断言＝没断言）
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-pace.js          → 全绿退出码 0
//       runtime\node\node.exe publish-pipeline\scripts\test-pace.js --selftest → 变异体逐条变红
const fs = require('fs');
const path = require('path');
const pace = require(path.join(__dirname, '..', 'lib', 'pace'));

const ROOT = path.join(__dirname, '..');            // publish-pipeline/
const IDX = path.join(ROOT, 'index.js');
const CFG = path.join(ROOT, 'config.json');
const TASKBOOK = path.join(ROOT, 'cron', 'ld-shunqi-daily.taskbook.md');
// 1117 起任务书拆为核心＋创作分册＋发布分册；节奏行在第 5 步＝发布分册，三本合并后做描述断言
const TASKBOOKS = [
  TASKBOOK,
  path.join(ROOT, 'cron', 'ld-shunqi-create.taskbook.md'),
  path.join(ROOT, 'cron', 'ld-shunqi-publish.taskbook.md'),
];
const readTaskbooks = () => TASKBOOKS.map((f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')).join('\n');

let pass = 0, fail = 0;
function ok(msg) { pass++; console.log('  ✅ ' + msg); }
function bad(msg, hint) { fail++; console.log('  ❌ ' + msg + (hint ? '\n     → ' + hint : '')); }
function eq(actual, expected, msg) {
  if (actual === expected) { ok(msg + '（' + JSON.stringify(actual) + '）'); return true; }
  bad(msg + '：期望 ' + JSON.stringify(expected) + '，实得 ' + JSON.stringify(actual));
  return false;
}

// ── 夹具：一个「非真 config.json」的最小 cfg，用来测纯函数（不依赖仓库实值） ──
function fixtureCfg() {
  return {
    behavior: { articleGapMinMin: 1, articleGapMaxMin: 2 },
    platforms: {
      shunqi: { articleGapSecMin: 30, articleGapSecMax: 60, noRepublishBlocked: true },
      zhihu: { },
      brokenLo: { articleGapSecMin: -5, articleGapSecMax: 60 },
      brokenOrder: { articleGapSecMin: 90, articleGapSecMax: 30 },
      brokenType: { articleGapSecMin: 'ten', articleGapSecMax: 60 },
      onlyMin: { articleGapSecMin: 20 },
    },
  };
}

// ── 断言函数：输入 (cfg, indexSrc, taskbookSrc)，返回失败条数。--selftest 靠喂变异体证明它能红 ──
function checkGap(cfg) {
  const out = [];
  const sq = pace.gapBounds(cfg, 'shunqi');
  if (sq.source !== 'platform' || sq.min !== 30000 || sq.max !== 60000) out.push('顺企覆盖未生效：' + JSON.stringify(sq));
  const zh = pace.gapBounds(cfg, 'zhihu');
  if (zh.source !== 'behavior' || zh.min !== 60000 || zh.max !== 120000) out.push('未覆盖平台没走全局 1-2 分钟：' + JSON.stringify(zh));
  if (pace.gapMs(cfg, 'shunqi', () => 0) !== 30000) out.push('gapMs(rnd=0) 不等于区间下沿');
  if (pace.gapMs(cfg, 'shunqi', () => 1) !== 60000) out.push('gapMs(rnd=1) 不等于区间上沿');
  if (pace.gapMs(cfg, 'shunqi', () => 0.5) !== 45000) out.push('gapMs(rnd=0.5) 不等于区间中点');
  for (const p of ['brokenLo', 'brokenOrder', 'brokenType']) {
    const b = pace.gapBounds(cfg, p);
    if (b.source !== 'behavior-fallback' || b.min !== 60000) out.push(p + ' 非法覆盖未回退全局：' + JSON.stringify(b));
  }
  const om = pace.gapBounds(cfg, 'onlyMin');
  if (om.source !== 'platform' || om.min !== 20000 || om.max !== 120000) out.push('只给 min 时应取 min＋全局 max：' + JSON.stringify(om));
  if (pace.gapMs(cfg, 'brokenLo') < 60000) out.push('回退后仍给出低于全局下沿的间隔（＝静默把防风控设小）');
  return out;
}

function checkBlocked(cfg) {
  const out = [];
  if (!pace.skipBlockedOnRerun(cfg, 'shunqi', { status: 'blocked' })) out.push('顺企 blocked 没被判成终态');
  if (pace.skipBlockedOnRerun(cfg, 'shunqi', { status: 'done' })) out.push('顺企 done 被误判为不再重投');
  if (pace.skipBlockedOnRerun(cfg, 'shunqi', { status: 'retry' })) out.push('顺企 retry 被误判为终态（retry 仍该发）');
  if (pace.skipBlockedOnRerun(cfg, 'shunqi', undefined)) out.push('顺企无 progress 条目却判跳过（首投被吞）');
  if (pace.skipBlockedOnRerun(cfg, 'zhihu', { status: 'blocked' })) out.push('未打标记的平台被判终态（改动外溢）');
  return out;
}

function checkMaxItems() {
  const out = [];
  if (pace.maxItemsFrom(['--publish', 'a.json']).n !== 0) out.push('缺 --max-items 应返回 0（不限轮次）');
  if (pace.maxItemsFrom(['--max-items', '10']).n !== 10) out.push('--max-items 10 应解析成 10');
  const zero = pace.maxItemsFrom(['--max-items', '0']);
  if (zero.n !== 0 || zero.badRaw !== '0') out.push('--max-items 0 应退 0 并报回原值：' + JSON.stringify(zero));
  const miss = pace.maxItemsFrom(['--max-items']);
  if (miss.n !== 0 || !miss.badRaw) out.push('--max-items 缺值应退 0 并报回提示：' + JSON.stringify(miss));
  const nan = pace.maxItemsFrom(['--max-items', 'abc']);
  if (nan.n !== 0 || nan.badRaw !== 'abc') out.push('--max-items abc 应退 0 并报回原值：' + JSON.stringify(nan));
  const frac = pace.maxItemsFrom(['--max-items', '2.5']);
  if (frac.n !== 0 || frac.badRaw !== '2.5') out.push('--max-items 2.5 非整数应退 0 并报回：' + JSON.stringify(frac));
  return out;
}

// 接线断言：源码里必须真的走 pace，且描述（任务书）与代码同批
const PANEL = path.join(ROOT, 'auth-manager', 'public', 'index-unified.html');
const readPanel = () => (fs.existsSync(PANEL) ? fs.readFileSync(PANEL, 'utf8') : '');
function checkWiring(indexSrc, taskbookSrc, cfg, panelSrc) {
  const panel = panelSrc === undefined ? readPanel() : panelSrc;
  const out = [];
  if (!/pace\.gapMs\(/.test(indexSrc)) out.push('index.js 未调用 pace.gapMs（篇间隔又变回行内表达式）');
  if (/cfg\.behavior\.articleGapMaxMin\s*-\s*cfg\.behavior\.articleGapMinMin/.test(indexSrc)) out.push('index.js 仍留着行内 articleGap 随机表达式（第二份判据）');
  if (!/pace\.skipBlockedOnRerun\(/.test(indexSrc)) out.push('index.js 未调用 pace.skipBlockedOnRerun（blocked 仍会被重投）');
  if (!/pace\.maxItemsFrom\(/.test(indexSrc)) out.push('index.js 未解析 --max-items（单轮无上限＝会被 1 小时窗口截断）');
  // 枚举是「同一事实写在两处」的典型：引擎发这个值、看板按这个值渲染。缺一条断言就会变成
  // 看板静默把 skipped-blocked 当未知状态显示（0922 定：多处存的事实必须有一处机器断言）
  if (/status: 'skipped-blocked'/.test(indexSrc) && !/'skipped-blocked':/.test(panel)) {
    out.push('引擎会发 skipped-blocked，但 9876 看板 index-unified.html 的 ITEM_STATUS 没有该枚举（看板会退化成显示原始串）');
  }
  const sq = (cfg.platforms || {}).shunqi || {};
  if (!(sq.articleGapSecMin > 0 && sq.articleGapSecMax >= sq.articleGapSecMin)) out.push('config.json 顺企块缺 articleGapSecMin/Max');
  if (sq.noRepublishBlocked !== true) out.push('config.json 顺企块缺 noRepublishBlocked:true');
  if (!/--max-items\s+\d+/.test(taskbookSrc)) out.push('客户机任务书第 5 步没写 --max-items 轮次上限（描述与代码脱批）');
  if (!/30[~\-]60\s*秒/.test(taskbookSrc)) out.push('客户机任务书第 5 步的「节奏行」没同步顺企新间隔（描述漂移）');
  const others = Object.keys((cfg.platforms || {})).filter((p) => (cfg.platforms[p] || {}).articleGapSecMin !== undefined && p !== 'shunqi');
  if (others.length) out.push('除顺企外还有平台带 articleGapSec 覆盖（改动外溢，需逐台举证）：' + others.join(','));
  return out;
}

function runAll(indexSrc, taskbookSrc, cfg) {
  return [...checkGap(cfg), ...checkBlocked(cfg), ...checkMaxItems(), ...checkWiring(indexSrc, taskbookSrc, cfg)];
}

// ── 正例：读真树 ──
function main() {
  const indexSrc = fs.readFileSync(IDX, 'utf8');
  const taskbookSrc = readTaskbooks();
  const realCfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  if (!fs.existsSync(TASKBOOK)) console.log('  ℹ 任务书不在位（' + TASKBOOK + '），跳过其描述断言——客户机侧才有该文件的机器不跑本条');

  console.log('① 篇间间隔解析（顺企网覆盖 / 其余全局 / 端点 / 非法回退）');
  const g = checkGap(fixtureCfg());
  g.length ? g.forEach((m) => bad(m)) : ok('全部通过');

  console.log('② blocked 终态判据');
  const b = checkBlocked(fixtureCfg());
  b.length ? b.forEach((m) => bad(m)) : ok('全部通过');

  console.log('③ --max-items 解析');
  const mi = checkMaxItems();
  mi.length ? mi.forEach((m) => bad(m)) : ok('全部通过');

  console.log('④ 接线与描述一致性（真树）');
  const realGap = pace.gapBounds(realCfg, 'shunqi');
  const w = checkWiring(indexSrc, taskbookSrc, realCfg);
  w.length ? w.forEach((m) => bad(m)) : ok('全部通过');
  if (realGap.source === 'platform') ok('真 config.json 顺企间隔＝' + (realGap.min / 1000) + '-' + (realGap.max / 1000) + ' 秒（现算，非手抄）');

  const fails = g.length + b.length + mi.length + w.length;
  console.log('');
  console.log(`通过 ${pass} / 失败 ${fail}`);
  if (process.env.PACE_EXPECT_FAIL && String(process.env.PACE_EXPECT_FAIL) !== String(fails)) {
    console.log(`⚠ PACE_EXPECT_FAIL=${process.env.PACE_EXPECT_FAIL} 但实得 ${fails}`);
  }
  process.exit(fails ? 1 : 0);
}

// ── 变异体：证明每条断言都能红（0928 起本空间的规矩：先证探针能红，再信它全绿） ──
function selftest() {
  const cfg = fixtureCfg();
  const INDEX_OK = fs.readFileSync(IDX, 'utf8');
  const BOOK_OK = readTaskbooks();
  const REAL_CFG = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  const cases = [
    ['顺企覆盖被删', () => { const c = JSON.parse(JSON.stringify(cfg)); delete c.platforms.shunqi.articleGapSecMin; delete c.platforms.shunqi.articleGapSecMax; return checkGap(c); }],
    ['顺企覆盖被设成 0 秒', () => { const c = JSON.parse(JSON.stringify(cfg)); c.platforms.shunqi.articleGapSecMin = 0; c.platforms.shunqi.articleGapSecMax = 0; return checkGap(c).length ? checkGap(c) : ['未红：0 秒间隔被当成合法值']; }],
    ['非法覆盖不再回退全局', () => { const orig = pace.gapBounds; pace.gapBounds = (c, p) => { const pf = (c.platforms || {})[p] || {}; return { min: (Number(pf.articleGapSecMin) || 0) * 1000, max: (Number(pf.articleGapSecMax) || 0) * 1000, source: pf.articleGapSecMin !== undefined ? 'platform' : 'behavior' }; }; const r = checkGap(cfg); pace.gapBounds = orig; return r.length ? r : ['未红：去掉合法性校验后断言仍全绿']; }],
    ['blocked 终态标记被删', () => { const c = JSON.parse(JSON.stringify(cfg)); delete c.platforms.shunqi.noRepublishBlocked; return checkBlocked(c); }],
    ['blocked 判据被放宽成认所有状态', () => { const orig = pace.skipBlockedOnRerun; pace.skipBlockedOnRerun = (c, p, e) => !!((c.platforms || {})[p] || {}).noRepublishBlocked && !!e; const r = checkBlocked(cfg); pace.skipBlockedOnRerun = orig; return r.length ? r : ['未红：done/retry/无条目 全被判成终态却没人抓到']; }],
    ['--max-items 解析退化成恒 0', () => { const orig = pace.maxItemsFrom; pace.maxItemsFrom = () => ({ n: 0, badRaw: null }); const r = checkMaxItems(); pace.maxItemsFrom = orig; return r; }],
    ['index.js 改回行内表达式', () => checkWiring('const gap = Math.floor(Math.random() * (cfg.behavior.articleGapMaxMin - cfg.behavior.articleGapMinMin + 1));', BOOK_OK, REAL_CFG)],
    ['config 顺企块被删空', () => checkWiring(INDEX_OK, BOOK_OK, { behavior: { articleGapMinMin: 1, articleGapMaxMin: 2 }, platforms: { shunqi: {} } })],
    ['任务书节奏行没同步', () => checkWiring(INDEX_OK, '节奏由引擎管（篇间防风控 1-2 分钟）', REAL_CFG)],
    ['看板枚举少了 skipped-blocked', () => checkWiring(INDEX_OK, BOOK_OK, REAL_CFG, "const ITEM_STATUS = { 'done': {}, 'skipped-done': {} };")],
    ['第三个平台偷偷加了覆盖', () => { const c = JSON.parse(JSON.stringify(REAL_CFG)); c.platforms.zhihu = Object.assign({}, c.platforms.zhihu, { articleGapSecMin: 5 }); return checkWiring(INDEX_OK, BOOK_OK, c); }],
  ];
  let red = 0, green = 0;
  for (const [name, fn] of cases) {
    let out = [];
    try { out = fn() || []; } catch (e) { out = ['抛异常 ' + e.message]; }
    if (out.length) { red++; console.log('  🔴 能红：' + name + ' → ' + out[0].slice(0, 90)); }
    else { green++; console.log('  ⚠ 未红（断言失效）：' + name); }
  }
  console.log('');
  console.log(`selftest 汇总：变异体 ${red} / ${cases.length} 变红，未红 ${green}`);
  process.exit(green ? 1 : 0);
}

if (process.argv.includes('--selftest')) selftest(); else main();
