// lib/sq-model-failover.js —— 示例企业A顺企班创作模型自动 failover + 连续失败告警 + 限流冷却（1103 起，1105 加冷却）。
//
// 为什么：1103 实测——opencode-go 额度 429 后，班从 03:05 到 13:00 静默空转 10 小时
//（每 30 分钟一哨全部 1 秒失败，靠人工 4 次/日巡检才发现）。provider 层错误都是
// 「换一个供应商立刻能跑」的类别，机器自己切比等人切快得多。
//
// 1105 用户提醒「deepseek-v4.1-flash-free 好像有限额」，据此改两处：
//   ① 判据从「五种白名单」改成「任何 provider.* 都算可切换」。实测 opencode 二进制里
//      FreeUsageLimitError 映射成 provider.free-limit、另有 provider.rate-limit——
//      旧正则都没列，免费档被限时不会切，班每 30 分钟空转一次（正是用户担心的形态）。
//   ② 被限过的模型进冷却期（state.cool），链上直接跳过，不再每哨回头撞一次：
//      免费档 6h、kimi 10h（5 小时窗口 + 余量）、rate-limit 15min、其余 provider 30min。
//      冷却到期自动恢复；某模型成功跑完一轮也会立刻清掉自己的冷却。
//
// 判据全部来自 opencode 创作日志的既有输出，不新增埋点：
//   - 一轮创作成败：日志里最后一个 `== finished | exit=N ==` 行；
//   - 失败类别：该行之前的 error JSON 里 `error.type`（provider.* 才触发切换）；
//   - 状态：临时文件\sq-model-state.json {current, failStreak, lastFinishedKey, cool}；
//   - 告警：failStreak >= 3（任何类别）→ 写 alarmFile，调用方打日志红字。
//
// ⚠ 去重键：同一轮 finished 会被后续每哨重复读到，用 finished 行的时间戳做 key，
//    state 里已见过的 key 不再累计 streak（否则 30 分钟一哨会把 1 次失败数成 N 次）。
//
// 用法（sq_daily_run.js，模块加载时跑一次即可，幂等）：
//   const fo = require('../lib/sq-model-failover');
//   const d = fo.decide({ defaultModel, logFile, stateFile, alarmFile });
//   // d.model 用于 -Model；d.alarm 时调用方写告警并打日志
'use strict';
const fs = require('fs');
const path = require('path');

// 供应商轮换链＝lead（最优先档，配置正本 publish-pipeline/cron/sq-free-pool.json 的 lead，
// 1105 晚用户定：kimi 优先）＋免费池（同文件 models[] 里 enabled=true 的顺序，作 kimi 冷却期过渡）
// ＋付费兜底（同文件 paidBackups，现为空——基元律动已按用户决定移除，不再充值）。
// 1105 用户定：搞成池，哪个停了就换另一个——停用/新增只改配置不动代码；CLI 升级后新出现
// 的免费档（如 ling-3.1-flash-free）把 enabled 改 true 即可。
// 读不到配置就退回内置两条，保证老机器（包里没有该 JSON）照常能跑。
const POOL_FILE = path.join(__dirname, '..', 'cron', 'sq-free-pool.json');
const FALLBACK_LEAD = ['kimi-code-plan-cn/kimi-for-coding'];
const FALLBACK_FREE = ['opencode/deepseek-v4.1-flash-free'];
const FALLBACK_PAID = [];

function loadChain() {
  try {
    const j = JSON.parse(fs.readFileSync(POOL_FILE, 'utf8'));
    const lead = (j.lead || []).filter(m => typeof m === 'string' && m);
    const free = (j.models || []).filter(m => m && m.enabled && m.id).map(m => String(m.id));
    const paid = (j.paidBackups || []).filter(m => m && m.id).map(m => String(m.id));
    const chain = [...new Set(lead.concat(free).concat(paid))];
    if (chain.length) return chain;
  } catch (e) { /* 配置缺失/损坏：退回内置 */ }
  return [...new Set(FALLBACK_LEAD.concat(FALLBACK_FREE).concat(FALLBACK_PAID))];
}

const PAIRS = loadChain();
// 任何 provider 层失败都换供应商：换一个立刻能跑，留在原地只会每个哨空转一次。
const PROVIDER_ERR = /^provider\./;
// 属于「额度/限流」的子集——只有这一类才给模型挂冷却期（其他 provider 错可能是请求本身的问题）。
const LIMIT_ERR = /^provider\.(quota|rate-limit|free-limit|budget|overloaded)/;
const FAILOVER_AT = 2;   // 同模型连续 2 次 provider 失败即切换（一轮哨 30 分钟，等不起第 3 次）
const ALARM_AT = 3;      // 连续失败 3 轮（任何原因）→ 告警
const SCAN_LINES = 400;  // 从日志尾向前扫的行数窗口（一轮的 error+finished 必在此范围内）

const H = 3600e3, MIN = 60e3;
// 冷却时长：按「这个额度多久能回来」的量级取，宁可短一点也别长期不用。
//   rate-limit 是瞬时/分钟级限流 → 15 分钟就够；quota 类才按供应商的额度窗口算。
function cooldownFor(model, errType) {
  if (errType === 'provider.rate-limit') return 15 * MIN;
  if (/-free$/.test(model)) return 6 * H;          // zen 免费档：限额窗口未公开，按 6h 试；若按日重置最多浪费两次尝试
  if (/kimi/.test(model)) return 5 * H + 10 * MIN;  // kimi 明说 5 小时窗口，加 10 分钟余量
  // 1106：基元律动余额清仓——按量付费余额耗尽表现为 budget/quota 类错误，默认 30min 冷却会每半小时
  // 撞墙刷日志；挂 30 天冷冻（充值后到期自动重试恢复），期间链上其他档正常接管。
  if (/rhythnm/.test(model) && /^provider\.(budget|quota)/.test(errType)) return 30 * 24 * H;
  return 30 * MIN;                                  // 按量付费：多半是瞬时限流
}

// 读日志尾部：最后一个 finished 行的 exit + 其前的 provider 错误类型 + 去重 key
function tailError(logFile) {
  let txt;
  try { txt = fs.readFileSync(logFile, 'utf8'); } catch (e) { return null; }
  const lines = txt.split(/\r?\n/);
  let exit = null, key = null, providerErr = null;
  const start = Math.max(0, lines.length - SCAN_LINES);
  for (let i = lines.length - 1; i >= start; i--) {
    const l = lines[i];
    if (exit === null) {
      const m = l.match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] == finished \| exit=(\d+) ==/);
      if (m) { key = m[1]; exit = Number(m[2]); continue; }
      continue;
    }
    // 已定位 finished，向更早扫最近一个 error.type（error 行在 finished 之前）
    const em = l.match(/"error":\{"type":"([^"]+)"/);
    if (em) {
      if (PROVIDER_ERR.test(em[1])) providerErr = em[1];
      break;
    }
  }
  return exit === null ? null : { exit, key, providerErr };
}

// 链指纹：PAIRS 一变（换主力/加减档），各机的 state 位置就作废、回到链头。
// 没有这条，改主力后老机器还会拿 state.current 里的旧模型跑（1105 换免费档踩的就是这个）。
const CHAIN_KEY = PAIRS.join('|');

// 从 start 起沿链找第一个不在冷却里的模型；全在冷却就取最早到期的那格。
function pickModel(start, cool, now) {
  const i0 = Math.max(0, PAIRS.indexOf(start));
  for (let k = 0; k < PAIRS.length; k++) {
    const m = PAIRS[(i0 + k) % PAIRS.length];
    if (!cool[m] || cool[m] <= now) return { model: m, allCooling: false };
  }
  let best = PAIRS[i0], bestTs = Infinity;
  for (const m of PAIRS) {
    const ts = cool[m] || 0;
    if (ts < bestTs) { bestTs = ts; best = m; }
  }
  return { model: best, allCooling: true, until: bestTs };
}

// 本地 HH:mm（toISOString 是 UTC——1105 晚把 02:45 显示成 18:45，排查时误导了半天）
function fmt(ts) {
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function decide(opts) {
  const stateFile = opts.stateFile;
  const now = Date.now();
  let st = { current: opts.defaultModel || PAIRS[0], failStreak: 0, lastFinishedKey: null, chainKey: CHAIN_KEY, cool: {} };
  try {
    st = Object.assign(st, JSON.parse(fs.readFileSync(stateFile, 'utf8')));
  } catch (e) { /* 首跑或无状态文件，用默认 */ }
  if (!st.cool || typeof st.cool !== 'object') st.cool = {};
  // 过期的冷却清掉，state 不涨
  for (const m of Object.keys(st.cool)) if (!(st.cool[m] > now)) delete st.cool[m];

  const last = opts.logFile ? tailError(opts.logFile) : null;
  let switched = false, alarm = false;
  let reason = 'keep';
  let chainNote = '';

  if (st.chainKey !== CHAIN_KEY) {
    // 链定义换了：位置重置到链头，但保留 lastFinishedKey（同一轮结果不重复计数）
    const from = st.current;
    st.current = opts.defaultModel || PAIRS[0];
    st.failStreak = 0;
    st.chainKey = CHAIN_KEY;
    switched = true;
    chainNote = 'chain changed ' + from + ' -> ' + st.current;
  }

  if (last && last.key !== st.lastFinishedKey) {
    // 新的一轮 finished 记录，才累计
    st.lastFinishedKey = last.key;
    // 1105 晚：错误归属用 runningModel（起班器在拉起子进程前写入的本轮实际模型），
    // 不用 st.current——current 会被链重置/人工修正改动，与「产生这条日志的轮」错位，
    // 会把别人的错误挂到它头上（实测 21:05 轮 glm-free 的 free-limit 错挂给 kimi）。
    const from = st.runningModel || st.current;
    delete st.runningModel;
    if (last.exit !== 0) {
      st.failStreak++;
      const isLimit = !!(last.providerErr && LIMIT_ERR.test(last.providerErr));
      if (isLimit) {
        // 额度/限流：立刻挂冷却并换下一个（不必等第 2 次——同一窗口里再试还是同样的错）
        const until = now + cooldownFor(from, last.providerErr);
        st.cool[from] = until;
        chainNote = (chainNote ? chainNote + ' | ' : '') + 'cooldown ' + from + ' until ' + fmt(until);
        // 1105 晚（kimi 优先）：切换永远从链头找第一个可用的——kimi 排在 from 前面，
        // 从 from 的下一个找会把它永久跳过（实测 ds-free 失败后落到 glm-free、kimi 干等）。
        const pick = pickModel(PAIRS[0], st.cool, now);
        st.failStreak = 0;
        if (pick.model !== from) {
          st.current = pick.model;
          switched = true;
          reason = 'limit ' + last.providerErr + ' ' + from + ' -> ' + pick.model
            + (pick.allCooling ? ' (all cooling, earliest ' + fmt(pick.until) + ')' : '');
        } else {
          reason = 'no alternative model (all cooling)';
        }
      } else if (last.providerErr && st.failStreak >= FAILOVER_AT) {
        const pick = pickModel(PAIRS[0], st.cool, now);
        if (pick.model !== from) {
          st.current = pick.model;
          st.failStreak = 0;
          switched = true;
          reason = 'failover after ' + last.providerErr + ' ' + from + ' -> ' + pick.model
            + (pick.allCooling ? ' (all cooling, earliest ' + fmt(pick.until) + ')' : '');
        } else {
          reason = 'no alternative model (all cooling)';
        }
      } else if (st.failStreak >= ALARM_AT) {
        alarm = true;
        reason = 'alarm: ' + st.failStreak + ' consecutive failures';
      } else {
        reason = 'fail streak=' + st.failStreak + (last.providerErr ? ' (' + last.providerErr + ')' : '');
      }
    } else {
      st.failStreak = 0;
      delete st.runningModel;
      // 这个模型能跑通，冷却立刻作废（窗口已恢复）
      if (st.cool[st.current]) { delete st.cool[st.current]; chainNote = 'cooldown cleared ' + st.current; }
      reason = 'last round ok';
    }
  }

  // 当前模型还在冷却里（例如上一轮刚被限、还没到切换阈值）→ 回链头换到可用的一格
  if (st.cool[st.current] && st.cool[st.current] > now) {
    const pick = pickModel(PAIRS[0], st.cool, now);
    if (pick.model !== st.current) {
      chainNote = (chainNote ? chainNote + ' | ' : '') + st.current + ' cooling until ' + fmt(st.cool[st.current]);
      st.current = pick.model;
      switched = true;
      if (reason === 'keep') reason = 'skip cooling model';
    }
  }

  // 1106 链头回家：current 非链头且链头已可用 → 主动回链头（kimi 优先）。否则 failover 只在
  // 失败时切换，按量付费档会一路跑到余额耗尽（实测 kimi 冷却 07:45 过期后 rhythm 连跑 4 轮+）。
  if (st.current !== PAIRS[0] && !(st.cool[PAIRS[0]] > now)) {
    st.current = PAIRS[0];
    switched = true;
    if (reason === 'keep') reason = 'return to chain head';
  }

  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({
    current: st.current,
    failStreak: st.failStreak,
    lastFinishedKey: st.lastFinishedKey,
    chainKey: CHAIN_KEY,
    cool: st.cool,
    updatedAt: now,
  }, null, 1), 'utf8');

  if (alarm && opts.alarmFile) {
    fs.mkdirSync(path.dirname(opts.alarmFile), { recursive: true });
    fs.writeFileSync(opts.alarmFile, JSON.stringify({
      at: now,
      failStreak: st.failStreak,
      model: st.current,
      note: 'sq class consecutive failures, check opencode_daily_publish log',
    }, null, 1), 'utf8');
  }

  return {
    model: st.current,
    switched,
    alarm,
    reason: chainNote ? chainNote + ' | ' + reason : reason,
    failStreak: st.failStreak,
    cool: st.cool,
  };
}

module.exports = { decide, tailError, pickModel, cooldownFor, PAIRS, CHAIN_KEY, PROVIDER_ERR, LIMIT_ERR, FAILOVER_AT, ALARM_AT };
