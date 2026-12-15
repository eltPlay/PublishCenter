// lib/pace.js —— 发布节奏与「重投是否有益」的唯一判据源（1013 立）
//
// 为什么单独成模块（以前这三条都是 index.js 行内表达式，没有测试、也没有第二处能复用）：
//   1013 用客户机 publish-feed.jsonl 逐篇实测＝顺企网每篇浏览器工作 p50 **196 秒**，
//   而篇间防风控休息 1-2 分钟（均值 90 秒）＝**每篇 286 秒里 31% 是纯等待**；
//   同日顺企 blocked 共尝试 16 次、每次 228 秒全部无效（1009 三篇、1013 五篇最后都靠改词，
//   同标题重投零命中）＝白烧 61 分钟。产能问题的两个大头都在节奏判据里，所以它必须可测、可调。
//
// 三条判据：
//   ① gapBounds/gapMs   篇间防风控间隔：默认取 behavior.articleGapMinMin/MaxMin（分钟，全局），
//      平台块给 articleGapSecMin/SecMax（秒）时按平台覆盖。顺企 1013 起 30-60 秒。
//      ⚠ 覆盖值是「同一账号串行请求之间的最小间隔」，不是并发度——顺企网对裸请求 429 限流、
//      忌并发（正本＝规范/各平台写法规范.md 顺企网条），本模块只调间隔、不改串行。
//   ② skipBlockedOnRerun  平台块 noRepublishBlocked:true 时，status=blocked 的件在同日后续
//      续跑轮次里不再重投（重投已被两天证据证伪），交任务书第 6 步改词出新 id。
//   ③ maxItemsFrom      --max-items N：单轮最多真发几篇。定这条是因为 1013 实测引擎进程
//      **起跑整 1 小时被杀**（run1 07:08:37 起、08:08:28 打完「休息 1 分钟」后静默消失；
//      run2 08:35:35 起、09:35 前后同样消失；两轮都没有 run-end 事件），
//      30 篇被切成 4 轮、每轮都要重拉实例＋重扫断点。轮次上限由任务书写死，让每次调用落在
//      一小时窗口内，比指望调用方的超时配置更稳。
const fs = require('fs');
const path = require('path');

const CFG_FILE = path.join(__dirname, '..', 'config.json');

function loadCfg(file) {
  return JSON.parse(fs.readFileSync(file || CFG_FILE, 'utf8'));
}

function platformCfg(cfg, pname) {
  return (cfg && cfg.platforms && cfg.platforms[pname]) || {};
}

// 全局默认（分钟）→ 毫秒；缺键或非法值都退回 60000/120000（＝1013 之前的现行数）
function globalGapMs(cfg) {
  const b = (cfg && cfg.behavior) || {};
  const min = Number(b.articleGapMinMin);
  const max = Number(b.articleGapMaxMin);
  const lo = Number.isFinite(min) && min >= 0 ? min * 60000 : 60000;
  const hi = Number.isFinite(max) && max >= 0 ? max * 60000 : 120000;
  return { min: lo, max: Math.max(lo, hi) };
}

/**
 * 解析某平台的篇间间隔区间。
 * @returns {{min:number,max:number,source:string}} source: platform | behavior | behavior-fallback
 */
function gapBounds(cfg, pname) {
  const g = globalGapMs(cfg);
  const pf = platformCfg(cfg, pname);
  const hasMin = pf.articleGapSecMin !== undefined && pf.articleGapSecMin !== null;
  const hasMax = pf.articleGapSecMax !== undefined && pf.articleGapSecMax !== null;
  if (!hasMin && !hasMax) return { min: g.min, max: g.max, source: 'behavior' };
  const lo = hasMin ? Number(pf.articleGapSecMin) * 1000 : g.min;
  const hi = hasMax ? Number(pf.articleGapSecMax) * 1000 : g.max;
  // 非法值（负数、字符串、max<min）一律退回全局——宁可慢，不可把防风控间隔静默设成 0
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo < 0 || hi < lo) {
    return { min: g.min, max: g.max, source: 'behavior-fallback' };
  }
  return { min: lo, max: hi, source: 'platform' };
}

/** 抽一个篇间间隔（毫秒）。rnd 只用于测试注入。 */
function gapMs(cfg, pname, rnd) {
  const { min, max } = gapBounds(cfg, pname);
  const r = rnd || Math.random;
  if (max <= min) return min;
  return Math.round(min + r() * (max - min));
}

/** blocked 是否算终态（不再重投）。只对显式打了标记的平台生效。 */
function skipBlockedOnRerun(cfg, pname, entry) {
  return !!(platformCfg(cfg, pname).noRepublishBlocked && entry && entry.status === 'blocked');
}

/** 解析 --max-items N（缺省/非法返回 0＝不限轮次）；badRaw 带回来供调用方打提示。 */
function maxItemsFrom(argv) {
  const i = argv.indexOf('--max-items');
  if (i < 0) return { n: 0, badRaw: null };
  const raw = argv[i + 1];
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return { n: 0, badRaw: raw === undefined ? '(缺参数)' : String(raw) };
  return { n, badRaw: null };
}

module.exports = { loadCfg, gapBounds, gapMs, globalGapMs, skipBlockedOnRerun, maxItemsFrom, CFG_FILE };
