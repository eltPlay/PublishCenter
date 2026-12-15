// lib/state.js —— progress.json 断点续传（done/failed/blocked 三态 + needs-login）
const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('./atomic-write');

// 0917 根因修复（取代 0910 的「写前合并」）：load() 时给每个文件留一份**深拷贝快照**，
// save() 只把**本进程真正改过的键**（脏键：新键、或与快照值不同的键）写回磁盘，其余键一律
// 以磁盘现状为准。旧实现 Object.assign({}, disk, state) 是「内存态整文件盖磁盘态」——
// index.js 启动时把全量键（跨企业）读进内存、整批（约 50 分钟）跑完写回，两个企业的批次并发时，
// 后写者会拿自己启动时的旧快照把对方刚写的 done 盖回 retry（0917 实测：示例企业A 3 篇 done 被
// 07:59 启动、08:21 写回的示例企业B批次盖回，若不复核次日会重复发布）。
// 键形如 企业:itemId:平台，跨进程永不共享键（同键=同企业同平台，受 publock 串行保护），
// 所以「只写脏键」不会丢任何一方的写入。且每次 save 都重写**自启动以来的全部脏键**
// （对比的是 load 快照、不是上次 save），上一轮若输给 tmp+rename 的毫秒级竞态，下一次 save
// 会自愈重写；残余风险只剩「整批最后一次 save 恰好撞上竞态窗口」，概率可忽略。
// ⚠ 本模块不支持「删键」——没有任何调用方通过 save 删键（clean-progress/reset-progress
//   是直接重写文件、不走这里）；将来若要删键须另设计（如墓碑键），别悄悄改这里的语义。
const SNAPSHOTS = new Map();   // file → load() 时的键值快照（深拷贝，调用方会原地改返回值）

// 1014 加固：读失败**不再当空对象**（0917 脏键修复没覆盖的那条通道）。
//   · load 读失败当 {} ⇒ 本批条目全被视为「没发过」⇒ 整批重复对外发布（撤不回）；
//   · save 合并读失败当 {} ⇒ 只把脏键写进空表 ⇒ 别的企业在盘上的键被整体抹掉。
// 唯一合法的「空账本」是文件还不存在（ENOENT，首跑）。Windows 上对方进程 tmp+rename 的瞬间
// 读会 EBUSY/EPERM，属几百毫秒的竞态，重试几次再判死；判死就抛——让批次停下，而不是带着坏账本继续跑。
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) { Atomics.wait(SLEEP_BUF, 0, 0, ms); }

function readLedger(file, attempts) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('账本形状不是对象: ' + file);
      return v;
    } catch (e) {
      if (e && e.code === 'ENOENT') return {};            // 首跑：还没有账本，这是合法的空
      // 损坏（JSON 语法错）重试没有意义，当场判死
      if (e instanceof SyntaxError) throw new Error('断点账本损坏: ' + file + ' —— ' + e.message.slice(0, 80));
      lastErr = e;
      if (i < attempts - 1) sleepMs(120);
    }
  }
  throw new Error('断点账本读取失败（重试 ' + attempts + ' 次）: ' + file + ' —— ' + (lastErr && lastErr.message));
}

// 1102 P0：快照只在**首次 load** 时建立。
// 旧实现每次 load 都重置快照；index.js 拿到发布锁后为了防重复发布又 load 一次，
// 内存里的 prog 仍是批次启动时的旧对象 ⇒ 别家在这期间写下的 done 与内存旧值不同，
// 被当成本进程的脏键，save() 时覆盖回 retry（夹具 audit_state_reload_1102.js 已复现）。
function load(file) {
  const v = readLedger(file, 1);                          // 批次刚起就 load，没有竞态要躲
  if (!SNAPSHOTS.has(file)) SNAPSHOTS.set(file, JSON.parse(JSON.stringify(v)));
  return v;
}

// 1102 P0：只读复查。拿锁后要判断「别家是否已发完」时用它——读得到最新磁盘内容，
// 但不碰快照，因此不会把别家的写入变成本进程的脏键。
function peek(file) {
  return readLedger(file, 3);
}

// 1102 P0：跨进程落账互斥。
// 旧实现「读盘→合并→rename」没有任何互斥，两个进程交错时后写者赢；Windows 上并发
// rename 还会直接抛 EPERM（6 进程夹具：360 条只落 85 条，5 个进程崩）。锁只保护
// 「读-合并-写」这一小段，发布本身仍在锁外，不会拖慢批次。锁实现＝lib/file-lock.js。
const { withLock } = require('./file-lock');

function save(file, state) {
  const snap = SNAPSHOTS.get(file) || {};
  const dirty = [];
  for (const k of Object.keys(state)) {
    if (!(k in snap) || JSON.stringify(snap[k]) !== JSON.stringify(state[k])) dirty.push(k);
  }
  withLock(file, () => {
    const merged = readLedger(file, 4);                   // 读不到就抛，绝不以空表落盘抹掉他键
    for (const k of dirty) merged[k] = state[k];
    writeJsonAtomic(file, merged);
  });
}

function key(itemId, platform) { return `${itemId}:${platform}`; }

// 1102 A1：done 要分清「做成了什么」。旧实现只看 status==='done'——上一轮 `--draft` 存下的
// 草稿会把今天 `--publish` 整篇挡掉，稿子永远发不出去（报告里却什么都看不出来）。
// mode 省略＝只认 status（兼容旧调用方）；'draft'＝已正式发布的也算完成（再存草稿只会重复）。
function isDone(state, k, mode) {
  const v = state[k];
  if (!v || v.status !== 'done') return false;
  if (!mode || mode === 'draft') return true;
  return (v.mode || 'publish') === 'publish';   // 老条目没记 mode：那时只有正式发布
}

// 1112 加：「当日额度用尽」的延后判据（独立函数，**不动 classify 的词表** ⇒ 没开开关的平台一字不变）。
// 为什么单独一条：顺企在 config 打了 noRepublishBlocked ⇒ classify 判 blocked 就是终态、永不重投，
// 而 blocked 词表含「审核」「限流」——离线实跑 17 条候选文案（临时文件/probe_classify_1112.js）证明
// 「今日发布已达上限，相关稿件正在审核中」这种**额度＋审核混在一起**的提示会被判终态 ⇒ 隔天额度
// 恢复了也不发＝静默丢产。夜间班撞当日上限是常态，不是意外，所以必须有「延后可重投」这一档。
// 判据：命中额度特征词，且**不含**真·人工项（验证码/登录）——人工项永远优先，别拿延后掩盖它。
function quotaLike(msg) {
  const m = String(msg || '').toLowerCase();
  if (!m) return false;
  const human = ['captcha', '验证码', '登录', 'login'];
  if (human.some((h) => m.includes(h))) return false;
  // 内容长度类（「520 字超 500 上限」这种）文案里也带「上限」，但它不是当日额度——
  // 1112 夹具实跑抓到的：不排掉就会把「该改稿」的东西延到明天再撞一次，白等一天。
  const content = ['字数', '字符', '字超', '长度', '篇长', '太短', '太长'];
  if (content.some((h) => m.includes(h))) return false;
  // 1201：UI 失败现场 dump（选择器未命中时带出 URL/input数/可见文字）含「今日剩余/每日上限/还可发布」等额度词，
  //   尾提示本身也带「上限」——那是页面快照不是拒收理由。实测 yy261201 47 条全被误延后（页面显示今日剩余 19）。
  //   按 dump 特征词排除，别让「找不到输入框」冒充「额度用尽」静默延到次日；真额度拒收走 toast/回执、不带这些标记。
  const uiDump = ['可见文字=', 'input数=', '未找到标题输入框'];
  if (uiDump.some((h) => m.includes(h))) return false;
  const quota = ['今日', '明日', '上限', '剩余', '用完', '还可发布', '条数', '配额', 'quota', '积分不足', '余额不足'];
  return quota.some((h) => m.includes(h));
}

// 错误分类：blocked = 必须人工；failed = 可重试
function classify(e, msg) {
  const s = (e && e.message || '').toLowerCase();
  const m = (msg || '').toLowerCase();
  // 1124 补：「核验未命中、请人工到后台列表核对」＝必须人工，不是可重试。
  //   实测（11-24 03:02–06:02）：old-row-only 文案里没有「审核」⇒ 判 failed ⇒ retry 耗尽后仍落
  //   failed，而 sq-pub-dispatch 只跳 done/blocked ⇒ worker 每 10 分钟把同一篇**再提交一次**
  //   （两个 item retry 分别 16/21，今日 30 轮 remaining=1）＝持续制造重复投稿。判 blocked 才停。
  const blockedHits = ['captcha', '验证码', '登录', 'login', 'sensitive', '审核', '敏感', '违规', '营销', '限流', 'frequency', 'blocked', '列表核对'];
  if (blockedHits.some(h => s.includes(h) || m.includes(h))) return 'blocked';
  return 'failed';
}

function nextRetry(state, k, max) {
  const cur = (state[k] && state[k].retry) || 0;
  return cur >= max;
}

module.exports = { load, peek, save, key, isDone, classify, nextRetry, quotaLike };
