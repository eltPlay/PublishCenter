// publish-feed.js —— 发布事件流（append-only JSONL）
//
// 谁写：`index.js`（**唯一发布引擎**）在批次/篇目各阶段调用 emit()。未来任何脚本同理。
// 谁读：9876 授权中心（GET /api/publish/feed）→ 页面「发布进度」看板。
//
// 为什么不复用 progress.json：那是「最终断点」——每个键只存最后状态、被后写覆盖，且没有
// 「批次/开始时间/耗时/当前进度」这些**过程**信息。看板要的正是过程，故另开只追加的事件流。
// progress.json 仍是唯一断点（不因本文件改变语义），两者互不干扰。
//
// 为什么落 auth-state/：①`tidy_workspace.py` 的 PROTECTED_PARTS（夜间瘦身永不删）
// ②`make_full_package.py` 的 SKIP_PREFIXES（属运行状态、不进整体包）③服务与 CLI 都能写。
// ⚠ 因此它**不随机器走**：换机后事件流为空属预期（历史仍在 progress.json，由 /api/publish/summary 出）。
//
// 硬约束：**上报失败绝不影响发布**——所有写盘动作自己 try/catch，出错只返回 false，
// 调用方（发布循环）不需要关心。看板可以坏，发布不能坏。
const fs = require('fs');
const path = require('path');

// ⚠ 路径唯一来源=这里；`PUBLISH_FEED_FILE` 仅供 scripts/test-publish-feed.js 与排障时改落点，
//   日常一律不设（设了服务与 CLI 就会各写各的文件，看板看不到事件）。
const FEED_FILE = process.env.PUBLISH_FEED_FILE
  ? path.resolve(process.env.PUBLISH_FEED_FILE)
  : path.join(__dirname, '..', 'auth-state', 'publish-feed.jsonl');
const KEEP_DAYS = 30;                    // 事件保留期（写入时顺带裁剪）
const MAX_BYTES = 4 * 1024 * 1024;       // 体积兜底：超过就按 KEEP_DAYS 裁一次
const READ_LIMIT = 2000;                 // read() 默认最多返回多少条（最新的）

// 事件字段（**稳定契约**，页面按这些字段渲染，改字段须同步 规范/发布管线运维.md 的「发布看板」节）：
//   ts        毫秒时间戳
//   runId     批次 id（`YYYYMMDD-HHMMSS-<pid>`），同一轮发布的所有事件同值
//   phase     run-begin | item-begin | item-end | item-skip | run-end
//   ent       企业名
//   platform  平台 key（run-begin/run-end 为空）
//   itemId    item 的 id
//   title     标题（看板直接显示，省得再去 items 文件里找）
//   status    item-end：done|failed|blocked|needs-login|dryrun-ok；item-skip：skipped-done|skipped-unknown
//   url       成功时的链接（草稿型平台是后台编辑页，看板会标注）
//   err       失败原因（已截断，避免单条超大）
//   mode      draft | publish
//   batch     批次 JSON 文件名（不含目录）
//   seq/total 本批第几篇 / 共几篇
//   ms        该篇耗时（item-end 才有）
const ERR_MAX = 300;

let _warned = false;
function warnOnce(e) {
  if (_warned) return;
  _warned = true;
  // 只报一次：发布过程里每篇都报会淹没日志
  try { console.error('[publish-feed] 事件流写入失败（不影响发布）: ' + (e && e.message ? e.message : e)); } catch (_) {}
}

/** 生成批次 id：同一天同一秒重跑也不撞（带 pid） */
function newRunId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${stamp}-${process.pid}`;
}

/** 追加一条事件。成功返回 true；任何异常都吞掉并返回 false（发布不因看板受阻）。 */
function emit(evt) {
  try {
    const rec = { ts: Date.now(), ...evt };
    if (typeof rec.err === 'string' && rec.err.length > ERR_MAX) rec.err = rec.err.slice(0, ERR_MAX);
    if (!rec.runId) rec.runId = 'unknown';
    if (!rec.phase) return false;
    fs.mkdirSync(path.dirname(FEED_FILE), { recursive: true });
    fs.appendFileSync(FEED_FILE, JSON.stringify(rec) + '\n', 'utf8');
    maybePrune();
    return true;
  } catch (e) { warnOnce(e); return false; }
}

/** 读全部事件。损坏行（写一半/被截断）直接跳过——**不抛错、不静默清空**。 */
let _cache = { key: '', rows: null };
function readAll() {
  let st;
  try { st = fs.statSync(FEED_FILE); } catch (e) { return []; }
  // 1029 A8：看板每 5 秒读整份 ≤4MB 事件流；文件没变（size+mtime 相同）时复用上一份解析结果。
  const key = st.size + ':' + st.mtimeMs;
  if (_cache.key === key && _cache.rows) return _cache.rows;
  let raw = '';
  try { raw = fs.readFileSync(FEED_FILE, 'utf8'); } catch (e) { return []; }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch (_) { /* 截断行跳过 */ }
  }
  _cache = { key, rows: out };
  return out;
}

/**
 * 按条件读事件（升序返回）。
 * @param {{since?:number, ent?:string, limit?:number}} opts
 */
function read(opts = {}) {
  const { since = 0, ent = null, limit = READ_LIMIT } = opts;
  let list = readAll().filter((e) => (e.ts || 0) >= since && (!ent || e.ent === ent));
  if (list.length > limit) list = list.slice(-limit);
  return list;
}

/**
 * 把事件流聚成「批次」结构（纯函数，便于自测）。
 * 返回按开始时间倒序的 run 数组：{runId, ent, batch, mode, total, startedAt, finishedAt, items[], counts}
 */
function buildRuns(events) {
  const runs = new Map();
  const get = (id) => {
    if (!runs.has(id)) runs.set(id, { runId: id, ent: null, batch: null, mode: null, total: null, startedAt: null, finishedAt: null, items: [], counts: { done: 0, failed: 0, blocked: 0, other: 0 } });
    return runs.get(id);
  };
  for (const e of events) {
    const r = get(e.runId || 'unknown');
    if (e.phase === 'run-begin') {
      r.ent = e.ent || r.ent; r.batch = e.batch || r.batch;
      r.mode = e.mode || r.mode; r.total = e.total ?? r.total; r.startedAt = e.ts;
    } else if (e.phase === 'run-end') {
      r.finishedAt = e.ts;
      r.counts.runDone = e.done ?? null; r.counts.runFailed = e.failed ?? null;
    } else if (e.phase === 'item-begin' || e.phase === 'item-end' || e.phase === 'item-skip') {
      if (!r.ent && e.ent) r.ent = e.ent;
      if (!r.batch && e.batch) r.batch = e.batch;
      if (r.total == null && e.total != null) r.total = e.total;
      if (e.mode && !r.mode) r.mode = e.mode;
      let it = r.items.find((x) => x.itemId === e.itemId && x.platform === e.platform);
      // item-begin 与 item-end 是同一篇的两条事件 → 就地合并成一行（看板一行一篇）
      if (!it) { it = { itemId: e.itemId, platform: e.platform, title: e.title || '', seq: e.seq ?? null, startedAt: null, endedAt: null, status: 'running', url: null, err: null, ms: null }; r.items.push(it); }
      if (e.title) it.title = e.title;
      if (e.seq != null) it.seq = e.seq;
      if (e.phase === 'item-begin') { it.startedAt = e.ts; if (it.status === 'running') it.status = 'running'; }
      else {
        it.endedAt = e.ts;
        it.status = e.status || (e.phase === 'item-skip' ? 'skipped' : 'done');
        if (e.url) it.url = e.url;
        if (e.err) it.err = e.err;
        if (e.ms != null) it.ms = e.ms;
        else if (it.startedAt) it.ms = e.ts - it.startedAt;
        const bucket = it.status === 'done' ? 'done'
          : (it.status === 'blocked' || it.status === 'needs-login') ? 'blocked'
          // skipped-*（幂等跳过的，不是失败）与 dryrun-ok（填表不发布）都归 other，别混进失败数
          : (String(it.status).startsWith('skipped') || it.status === 'dryrun-ok') ? 'other'
          : 'failed';
        r.counts[bucket] = (r.counts[bucket] || 0) + 1;
      }
    }
    if (r.startedAt == null || e.ts < r.startedAt) r.startedAt = e.ts;
  }
  return [...runs.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

/** 事件文件体积/年龄超限时裁一次（保留 KEEP_DAYS 内）。返回被裁掉的条数。 */
function prune(opts = {}) {
  const keepDays = opts.keepDays || KEEP_DAYS;
  const lock = FEED_FILE + '.prune.lock';
  let lockFd = null;
  try {
    // 1029 C17：两个进程同时 prune，或 prune 期间有 append，会丢事件/写坏临时件。
    // 用 O_EXCL 锁让后来者直接跳过；临时名带 pid，避免共用同一个 `.tmp`。
    lockFd = fs.openSync(lock, 'wx');
  } catch (e) {
    if (e && e.code === 'EEXIST') return 0;
    return 0;
  }
  try {
    if (!fs.existsSync(FEED_FILE)) return 0;
    const all = readAll();                                  // 顺带把损坏行丢掉
    const cutoff = Date.now() - keepDays * 86400000;
    const kept = all.filter((e) => (e.ts || 0) >= cutoff);
    const dropped = all.length - kept.length;
    const tmp = FEED_FILE + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, kept.map((e) => JSON.stringify(e)).join('\n') + (kept.length ? '\n' : ''), 'utf8');
    fs.renameSync(tmp, FEED_FILE);                           // 原子替换，读侧不会看到半个文件
    return dropped;
  } catch (e) { warnOnce(e); return 0; }
  finally {
    try { fs.closeSync(lockFd); } catch (_) {}
    try { fs.unlinkSync(lock); } catch (_) {}
  }
}

function maybePrune() {
  try {
    const st = fs.statSync(FEED_FILE);
    const tooBig = st.size > MAX_BYTES;
    const tooOld = Date.now() - st.mtimeMs > KEEP_DAYS * 86400000;
    if (tooBig || tooOld) prune();
  } catch (_) {}
}

// ---------------------------------------------------------------- 实时态判定（0918 新增）
// 把「profile 下的 .publishing 心跳」与「事件流」对起来看，判出这条实时条**到底是什么**。
// 为什么需要：心跳有两种用途（发布 / open-platform 的窗口保活），而且可能残留——0918 用户看到
// 「明细已结束、上面还显示正在发布 11 分钟」，就是保活心跳被当成发布（TTL 15 分钟内都会这么显示）。
// 判据（按优先级，每条都能解释给自己听）：
//   ① src==='watch'                                    → watch：窗口保活（有人在你指定的企业×平台看页面）
//   ② 该 (ent,platform) 最新 item-end 晚于心跳写入时刻   → residue：那篇早发完了，心跳是残留
//   ③ 心跳 ageMs > LIVE_FRESH_MS                       → residue：发布中每篇都会重写心跳，超时=进程已停/被中断
//   ④ 其余                                             → publishing：确实在发
// 返回 {state, ageMs, lastEndAt, note}；纯函数（events 由调用方传入），便于正反测试。
const LIVE_FRESH_MS = 150 * 1000;   // 单篇上限 480s，但**心跳每篇开始都会重写**——150s 没有新心跳即可判残留
function classifyLive(hb, events, now = Date.now()) {
  const ageMs = (hb && typeof hb.ageMs === 'number') ? hb.ageMs : null;
  if (hb && hb.src === 'watch') return { state: 'watch', ageMs, lastEndAt: null, note: '窗口保活（open-platform 打开页面时写的，不是在发布）' };
  const since = hb && (hb.ts || hb.mtimeMs);
  let lastEndAt = null;
  for (const e of (events || [])) {
    if (e.phase !== 'item-end' && e.phase !== 'item-skip') continue;
    if (e.ent !== hb.ent || e.platform !== hb.platform) continue;
    if (lastEndAt === null || e.ts > lastEndAt) lastEndAt = e.ts;
  }
  if (since && lastEndAt && lastEndAt > since) {
    return { state: 'residue', ageMs, lastEndAt, note: '该平台最后一篇已结束（事件流有回执），这是残留心跳' };
  }
  if (ageMs !== null && ageMs > LIVE_FRESH_MS) {
    return { state: 'residue', ageMs, lastEndAt, note: `心跳已 ${Math.round(ageMs / 1000)}s 未更新（发布进程可能已结束或被中断）` };
  }
  return { state: 'publishing', ageMs, lastEndAt, note: null };
}

// ---------------------------------------------------------------- 在途条目过期（0918 新增）
// 为什么需要：条目的「发布中」是 `item-begin` 写出来的，**终态靠 `item-end`**。进程被强杀时
// （Windows `taskkill /F` 不给收尾机会）item-end 永远不会来 ⇒ 卡片**永远显示「发布中」**
// （0918 用户看到的「25 分钟还在发布中」就是被 kill 的那次运行留下的幽灵条目；同一次事故的
// 心跳残留由 classifyLive 管，但条目状态是另一套依据，所以这里单独补）。
// 判据（与 classifyLive 同思路，纯函数便于正反测试）：在途条目超过 ttlMs，且该 (企业,平台)
// **没有**活跃发布心跳（state==='publishing'）⇒ 标 `interrupted`。
// ⚠ 只标记、不改计数：它既不算 done 也不算 failed —— **发没发出去不知道**（实测那次其实发出去了），
// 所以文案要写「可能已发出，请按标题核对」，别让看板给出错误结论。
const STALE_ITEM_MS = 20 * 60 * 1000;   // 单篇实测 1~3 分钟；视频号冷启动 + 572 冷却也在 10 分钟量级
function markStale(runs, opts = {}) {
  const now = opts.now || Date.now();
  const ttlMs = opts.ttlMs || STALE_ITEM_MS;
  const active = new Set(opts.activePlatforms || []);   // 形如 "示例企业A/toutiao"
  let marked = 0;
  for (const r of (runs || [])) {
    let runningLeft = 0;
    for (const it of (r.items || [])) {
      if (it.status !== 'running') continue;
      const age = it.startedAt ? now - it.startedAt : null;
      if (age !== null && age > ttlMs && !active.has(`${r.ent}/${it.platform}`)) {
        it.status = 'interrupted';
        it.ms = age;
        it.err = it.err || `无结束回执（在途 ${Math.round(age / 60000)} 分钟、该平台无活跃发布心跳）：`
          + '发布进程可能被中断——**可能已发出**，请按标题到后台核对，别据此重发';
        marked++;
      } else {
        runningLeft++;
      }
    }
    // 批次级：没有 run-end、且已无在途条目 ⇒ 标 stale（页面把「进行中」渲染成「已中断」）。
    // ⚠ 0921 补：判据用的是 `now - startedAt`（批次**开始**，不是最后一条事件），而每日批次篇间要休息
    //   5~15 分钟、整批常跑 5 小时以上 ⇒ 休息窗口里三条判据同时成立，正在发布的批次会被误标「已中断」。
    //   页面原先不介意（`!finished` 一律展开），0921 把「已中断」改成默认收起后，这个误判会让正在跑的
    //   批次每次休息都自己折叠——所以批次级也要看活跃心跳（按企业匹配：批次跨多平台，run 上没有平台）。
    const entActive = r.ent && [...active].some((a) => a.startsWith(r.ent + '/'));
    if (!r.finishedAt && runningLeft === 0 && r.startedAt && now - r.startedAt > ttlMs && !entActive) r.stale = true;
  }
  return { marked, runs };
}

// ---------------------------------------------------------------- 最近失败 / 待处理（0921 新增）
// 为什么不能只读 progress.json：它的键是 `企业:itemId:平台`、**后写覆盖前写**（断点续传的本意），
// 于是"失败 → 换授权/改稿后按同一 itemId 补发成功"会把那次失败从断点文件里**抹掉**。
// 0921 实例：0920 搜狐两篇 06:36/06:54 记了 blocked，11:15 补发成功后同键变 done，
// 页面「最近失败」查无此败——而事件流里那两条 blocked 一直都在。
// 所以这里把两个数据源并起来：**事件流给失败历史，progress.json 给当前待处理**，
// 同一键只出一行（取最后一次失败），最后一次失败之后出现过成功 → 标 `recovered`（已补发成功）。
// ⚠ **两条配额各算各的**（未解决 limit 20 + 已补发 historyLimit 10）：合成一个窗口时，20 条老的
//   待处理项会把窗口占满、补发历史一条都进不来——那等于并集白做（0921 第一版就是这么写的，
//   拿真实数据一跑，搜狐那两条依然看不见）。顺序也按这个来：待处理在前，已补发垫后。
// ⚠ 事件流不随整体包分发（换机后为空），那时自动退回 progress.json 口径——所以两边都要读。
const FAIL_STATUSES = new Set(['retry', 'failed', 'blocked', 'needs-login']);
const OK_STATUSES = new Set(['done', 'dryrun-ok']);   // dryrun-ok 是填表不发布，skipped-* 是幂等跳过，都不算失败

/**
 * 并出「最近失败 / 待处理」清单（纯函数，便于正反自测）。
 * @param {Array} events 事件流（feed.read() 的返回）
 * @param {Object} prog  progress.json 解析出的对象
 * @param {{limit?:number, historyLimit?:number, ent?:string}} opts  未解决/已补发两条配额；ent 按企业过滤
 * @returns {Array<{key,ts,ent,platform,itemId,title,status,err,recovered,doneTs,doneUrl,source}>}
 */
function recentFailures(events, prog, opts) {
  const o = opts || {};        // 调用方可能显式传 null（默认参数只挡 undefined）
  const limit = o.limit > 0 ? o.limit : 20;
  const historyLimit = o.historyLimit > 0 ? o.historyLimit : 10;
  const entFilter = o.ent || null;
  const byKey = new Map();
  const slot = (k) => {
    if (!byKey.has(k)) byKey.set(k, { feed: null, prog: null });
    return byKey.get(k);
  };
  // 事件键与 progress 键同形：`企业:itemId:平台`（缺字段留空串，别让 undefined 变成另一个键）
  const keyOf = (e) => `${e.ent || ''}:${e.itemId || ''}:${e.platform || ''}`;
  const take = (cur, rec) => !rec ? cur : (!cur || Number(rec.ts || 0) > Number(cur.ts || 0) ? rec : cur);

  for (const e of (events || [])) {
    if (!e || e.phase !== 'item-end') continue;
    if (!FAIL_STATUSES.has(e.status) && !OK_STATUSES.has(e.status)) continue;
    if (!Number(e.ts || 0)) continue;                     // 没有时刻的记录排不进序，直接不收
    if (entFilter && e.ent !== entFilter) continue;
    const s = slot(keyOf(e));
    s.feed = s.feed || { fail: null, ok: null };
    if (FAIL_STATUSES.has(e.status)) s.feed.fail = take(s.feed.fail, e);
    else s.feed.ok = take(s.feed.ok, e);
  }
  for (const [k, v] of Object.entries(prog || {})) {
    if (!v || typeof v !== 'object') continue;
    if (!FAIL_STATUSES.has(v.status) && !OK_STATUSES.has(v.status)) continue;
    const parts = String(k).split(':');
    const entName = v.enterprise || parts[0] || '';
    if (entFilter && entName !== entFilter) continue;
    const rec = { ts: Number(v.ts || 0), ent: entName, itemId: parts.slice(1, parts.length - 1).join(':'),
                  platform: parts[parts.length - 1], status: v.status, err: v.err, url: v.url, title: '' };
    const s = slot(k);
    s.prog = s.prog || { fail: null, ok: null };
    if (FAIL_STATUSES.has(v.status)) s.prog.fail = take(s.prog.fail, rec);
    else s.prog.ok = take(s.prog.ok, rec);
  }

  const rows = [];
  for (const [k, s] of byKey) {
    const src = [s.feed, s.prog].filter(Boolean);
    let fail = null, ok = null;
    for (const x of src) {
      fail = take(fail, x.fail);
      ok = take(ok, x.ok);
    }
    if (!fail) continue;                                  // 只有成功记录的键不是失败
    const recovered = !!(ok && Number(ok.ts || 0) > Number(fail.ts || 0));
    rows.push({
      key: k, ts: Number(fail.ts || 0), ent: fail.ent || '', platform: fail.platform || '',
      itemId: fail.itemId || '', title: fail.title || '', status: fail.status,
      err: fail.err || '', recovered,
      doneTs: recovered ? Number(ok.ts || 0) : null,
      // ⚠ 剥掉查询串：公众号后台的成功 URL 形如 …/appmsg?…&token=REDACTED
      //   把 token 渲染进去＝把凭据贴到图上。文章页（sohu/baijiahao 等）本就没有查询串，不受影响。
      doneUrl: recovered ? (typeof ok.url === 'string' && ok.url ? ok.url.split('?')[0] : null) : null,
      source: s.feed && s.prog ? 'both' : (s.prog ? 'progress' : 'feed'),
    });
  }
  const byTs = (a, b) => b.ts - a.ts;
  const open = rows.filter((x) => !x.recovered).sort(byTs).slice(0, limit);
  const hist = rows.filter((x) => x.recovered).sort(byTs).slice(0, historyLimit);
  return open.concat(hist);
}

module.exports = { FEED_FILE, KEEP_DAYS, MAX_BYTES, LIVE_FRESH_MS, STALE_ITEM_MS, FAIL_STATUSES, newRunId, emit, read, readAll, buildRuns, recentFailures, prune, classifyLive, markStale };
