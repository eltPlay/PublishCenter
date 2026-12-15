// test-publish-feed.js —— `lib/publish-feed.js` 的回归测试（0917 9876 重构·批1）
//
// 为什么要有：事件流是页面「发布进度」看板的**唯一数据源**，而它写在发布链路里——
// 写坏了有两种失效形态，都很安静：①写失败把异常抛回发布循环（**看板坏了连带发布一起坏**）；
// ②字段名改了但页面还在读旧名（页面从此一片空白，且没有任何报错）。
// 本测试把这两种都钉住：字段契约 + 「上报失败绝不影响发布」+ 裁剪/损坏行容错。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-publish-feed.js   → 全绿退出码 0
//
// ⚠ 测试全程只写临时目录（靠 PUBLISH_FEED_FILE 重定向），**绝不动真实的 auth-state\publish-feed.jsonl**。
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = path.join(os.tmpdir(), 'wbfeed_' + process.pid);
const FEED = path.join(TMP, 'publish-feed.jsonl');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.PUBLISH_FEED_FILE = FEED;    // 必须在 require 之前设置（路径在模块加载时解析）

const feed = require(path.join(__dirname, '..', 'lib', 'publish-feed'));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const reset = () => { try { fs.unlinkSync(FEED); } catch (_) {} };

// ---------------------------------------------------------------- 1. 字段契约
// 页面按这些字段渲染，改名字必须同步改页面与运维册——这里钉住，免得静默变空白。
reset();
feed.emit({ runId: 'r1', phase: 'run-begin', ent: '示例企业A', batch: 'example_a-x.json', mode: 'publish', total: 2 });
feed.emit({ runId: 'r1', phase: 'item-begin', ent: '示例企业A', platform: 'csdn', itemId: 'a1', title: '标题一', seq: 1, total: 2, mode: 'publish' });
feed.emit({ runId: 'r1', phase: 'item-end', ent: '示例企业A', platform: 'csdn', itemId: 'a1', title: '标题一', seq: 1, total: 2, status: 'done', url: 'https://x/1' });
feed.emit({ runId: 'r1', phase: 'run-end', ent: '示例企业A', done: 1, failed: 0 });
const all = feed.readAll();
check('emit 追加事件且 readAll 逐行解析', all.length === 4, `${all.length} 条`);
const CONTRACT = ['ts', 'runId', 'phase', 'ent', 'platform', 'itemId', 'title', 'status', 'url', 'mode', 'batch', 'seq', 'total'];
const have = new Set(all.flatMap((e) => Object.keys(e)));
const missing = CONTRACT.filter((k) => !have.has(k));
check('事件字段覆盖页面契约（缺字段=页面静默不显示）', missing.length === 0, missing.length ? '缺 ' + missing.join('/') : '齐备');
check('每条事件自带 ts（看板排序与「今天」筛选都靠它）', all.every((e) => typeof e.ts === 'number' && e.ts > 0));
check('未显式给 err 时不写该字段（不产生 null 噪音）', all.every((e) => !('err' in e)));

// ---------------------------------------------------------------- 2. 上报失败绝不抛给发布
reset();
feed.emit({ phase: 'run-begin' });                                  // 没给 runId → 自动补
check('缺 runId 时自动补成 unknown（不抛错）', feed.readAll()[0].runId === 'unknown');
check('没有 phase 的记录被拒绝（返回 false，不写盘）', feed.emit({ ent: 'x' }) === false && feed.readAll().length === 1);
const badPath = path.join(TMP, 'not-a-dir', 'x.jsonl');             // 父路径是普通文件 → mkdir 必失败
fs.writeFileSync(path.join(TMP, 'not-a-dir'), 'x', 'utf8');
const realFeed = feed.FEED_FILE;
const realEmit = feed.emit;
// 直接构造一次「路径非法」的写入：换个不可用的落点跑一次 emit，断言它吞掉异常
{
  const child = require('child_process').spawnSync(process.execPath, ['-e',
    `process.env.PUBLISH_FEED_FILE=${JSON.stringify(badPath)};const f=require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'publish-feed.js'))});const r=f.emit({phase:'run-begin'});console.log('RET='+r);`
  ], { encoding: 'utf8' });
  const out = (child.stdout || '').trim();
  check('落点不可写时 emit 返回 false 且进程不崩（看板不能拖死发布）',
    child.status === 0 && /RET=false/.test(out), `退出码 ${child.status} / ${out.slice(0, 60)}`);
}

// ---------------------------------------------------------------- 3. read 过滤
reset();
feed.emit({ runId: 'r2', phase: 'item-end', ent: 'A', platform: 'csdn', itemId: '1', status: 'done' });
feed.emit({ runId: 'r2', phase: 'item-end', ent: 'B', platform: 'csdn', itemId: '2', status: 'done' });
const t1 = feed.readAll()[0].ts;
check('read 按企业过滤', feed.read({ ent: 'A' }).length === 1 && feed.read({ ent: 'B' }).length === 1);
check('read 按 since 过滤', feed.read({ since: t1 }).length >= 1 && feed.read({ since: Date.now() + 1000 }).length === 0);
check('read 的 limit 取最新的 N 条（不是最早的 N 条）',
  feed.read({ limit: 1 })[0].itemId === '2', 'limit=1 应拿到最后一条');

// ---------------------------------------------------------------- 4. 聚合成批次（页面一行一篇）
reset();
feed.emit({ runId: 'r3', phase: 'run-begin', ent: '示例企业A', batch: 'b.json', mode: 'publish', total: 3 });
feed.emit({ runId: 'r3', phase: 'item-begin', ent: '示例企业A', platform: 'toutiao', itemId: 'a', title: 'T1', seq: 1, total: 3 });
feed.emit({ runId: 'r3', phase: 'item-end', ent: '示例企业A', platform: 'toutiao', itemId: 'a', status: 'done', url: 'https://t/1' });
feed.emit({ runId: 'r3', phase: 'item-begin', ent: '示例企业A', platform: 'weixin', itemId: 'b', title: 'T2', seq: 2, total: 3 });
feed.emit({ runId: 'r3', phase: 'item-end', ent: '示例企业A', platform: 'weixin', itemId: 'b', status: 'failed', err: 'blocked: 无草稿箱' });
feed.emit({ runId: 'r3', phase: 'item-skip', ent: '示例企业A', platform: 'csdn', itemId: 'c', title: 'T3', status: 'skipped-done' });
feed.emit({ runId: 'r3', phase: 'run-end', ent: '示例企业A', done: 1, failed: 1 });
const runs = feed.buildRuns(feed.readAll());
check('buildRuns 把一轮事件聚成一个批次', runs.length === 1 && runs[0].runId === 'r3');
const run = runs[0];
check('批次继承 run-begin 的企业/批次名/模式/总篇数',
  run.ent === '示例企业A' && run.batch === 'b.json' && run.mode === 'publish' && run.total === 3);
check('item-begin 与 item-end 合并成一行（一篇一条，不是两条）', run.items.length === 3, `${run.items.length} 行`);
const a = run.items.find((x) => x.itemId === 'a');
check('成功篇目带上 url 与耗时字段', a.status === 'done' && a.url === 'https://t/1' && a.endedAt >= a.startedAt);
check('失败篇目保留 err 供就地展开', run.items.find((x) => x.itemId === 'b').err === 'blocked: 无草稿箱');
check('跳过篇目归类为 skipped-*（与失败分开统计）',
  run.items.find((x) => x.itemId === 'c').status === 'skipped-done');
check('counts 分别统计 done/failed/other', run.counts.done === 1 && run.counts.failed === 1 && run.counts.other === 1,
  JSON.stringify(run.counts));
check('批次有开始与结束时间', !!run.startedAt && !!run.finishedAt);

// dryrun-ok（填表不发布）不能被算成失败——否则每次 --dry-run 校验都在看板上留一条红
{
  const dry = feed.buildRuns([
    { ts: 1, runId: 'd1', phase: 'run-begin', total: 1 },
    { ts: 2, runId: 'd1', phase: 'item-begin', platform: 'csdn', itemId: 'x' },
    { ts: 3, runId: 'd1', phase: 'item-end', platform: 'csdn', itemId: 'x', status: 'dryrun-ok' }
  ])[0];
  check('dryrun-ok 归 other（不计入失败）', dry.counts.failed === 0 && dry.counts.other === 1, JSON.stringify(dry.counts));
}

// ---------------------------------------------------------------- 5. 损坏行与超长 err
reset();
fs.writeFileSync(FEED, '{"phase":"run-begin","ts":1}\n{"phase":"item-e', 'utf8');   // 第二行写了一半
fs.appendFileSync(FEED, 'nd","ts":2}\n', 'utf8');                                    // 补齐成一个完整行
check('截断行被跳过、不影响其它行（readAll 不抛错）', feed.readAll().length === 2, `${feed.readAll().length} 条`);
reset();
feed.emit({ phase: 'item-end', err: 'x'.repeat(900) });
check('超长 err 落盘前截断（单条事件不撑爆文件）', feed.readAll()[0].err.length === 300);

// ---------------------------------------------------------------- 6. 裁剪
reset();
const old = { ts: Date.now() - 40 * 86400000, runId: 'old', phase: 'run-end' };
fs.writeFileSync(FEED, JSON.stringify(old) + '\n' + JSON.stringify({ ts: Date.now(), runId: 'new', phase: 'run-end' }) + '\n', 'utf8');
const dropped = feed.prune({ keepDays: 30 });
check('prune 丢掉超过保留期的事件并返回条数', dropped === 1, `裁掉 ${dropped} 条`);
check('prune 后只留新事件、文件仍可解析', feed.readAll().length === 1 && feed.readAll()[0].runId === 'new');
check('prune 是原子替换（不留 .tmp 残件）', !fs.existsSync(FEED + '.tmp'));
check('prune 对不存在的文件返回 0（不抛错）', (() => { reset(); return feed.prune() === 0; })());

// ---------------------------------------------------------------- 7. 实时态判定（0918 新增）
// 为什么钉住：这几条判据决定看板顶部那条实时条说什么。判错的两个方向都是"看板撒谎"——
//   ① 把保活/残留心跳当「正在发布」（0918 用户实际遇到：明细已结束、上面还在计时 11 分钟）
//   ② 把真在发布的判成残留（用户以为发完了，其实还在跑）
{
  const ev = [
    { ts: 1000, phase: 'item-begin', ent: 'E', platform: 'weixin' },
    { ts: 2000, phase: 'item-end', ent: 'E', platform: 'weixin', status: 'done' }
  ];
  const base = { ent: 'E', platform: 'weixin' };
  const c = (hb, events = ev, now = 3000) => feed.classifyLive(Object.assign({}, base, hb), events, now);

  // 真实时序：item-begin(1000) → item-end(2000) → 下一篇 item-begin 时写心跳(3000，此刻正在发)
  check('新鲜发布心跳（晚于上一篇结束）+ 该篇还没结束 → publishing',
    c({ ts: 3000, src: 'publish', mtimeMs: 3000, ageMs: 10 * 1000 }).state === 'publishing');
  check('保活心跳（src=watch）→ watch，绝不显示「正在发布」',
    c({ ts: 1500, src: 'watch', mtimeMs: 1500, ageMs: 5 * 1000 }).state === 'watch');
  check('该平台最后一篇已结束（item-end 晚于心跳）→ residue',
    c({ ts: 1000, src: 'publish', mtimeMs: 1000, ageMs: 60 * 1000 }).state === 'residue');
  check('心跳超 150s 未更新 → residue（进程停了/被中断）',
    c({ ts: 2500, src: 'publish', mtimeMs: 2500, ageMs: 200 * 1000 }).state === 'residue');
  check('145s 内仍算 publishing（别把慢篇误判成残留）',
    c({ ts: 2500, src: 'publish', mtimeMs: 2500, ageMs: 145 * 1000 }).state === 'publishing');
  check('别的企业/平台的 item-end 不影响本平台判定',
    c({ ts: 500, src: 'publish', mtimeMs: 500, ageMs: 1000 },
      [{ ts: 9999, phase: 'item-end', ent: 'OTHER', platform: 'weixin' }]).state === 'publishing');
  check('旧格式心跳（无 src）按发布处理（历史文件不必迁移）',
    c({ ts: 2500, mtimeMs: 2500, ageMs: 1000 }).state === 'publishing');
  check('residue 判定带原因（页面要显示给用户看）', !!c({ ts: 1000, mtimeMs: 1000, ageMs: 60000 }).note);
}

// ---------------------------------------------------------------- 8. 心跳读写（driver.readPublishing）
// 心跳内容 0918 起是 JSON {ts,src}；旧的纯数字必须照样读得出来（否则老残留文件会被判成"没有心跳"）
{
  const driver = require(path.join(__dirname, '..', 'lib', 'driver'));
  const dir = path.join(TMP, 'hb', 'weixin');
  fs.mkdirSync(dir, { recursive: true });
  check('没有心跳文件 → readPublishing 返回 null', driver.readPublishing(dir) === null);
  driver.markPublishing(dir, 'watch');
  const w = driver.readPublishing(dir);
  check('markPublishing(src=watch) 能读回 src 与 ts', w && w.src === 'watch' && typeof w.ts === 'number' && w.ageMs >= 0, JSON.stringify(w));
  driver.markPublishing(dir);                                    // 默认 = publish
  check('markPublishing() 默认 src=publish', driver.readPublishing(dir).src === 'publish');
  check('isPublishing 仍按 mtime 判（巡检/快检的避让逻辑不受影响）', driver.isPublishing(dir) === true);
  fs.writeFileSync(path.join(dir, '.publishing'), String(Date.now() - 1000), 'utf8');   // 旧格式
  const legacy = driver.readPublishing(dir);
  check('旧格式（纯时间戳）读成 src=publish 且 ts 正确', legacy.src === 'publish' && legacy.ts > 0, JSON.stringify(legacy));
  driver.clearPublishing(dir);
  check('clearPublishing 后 isPublishing=false 且 readPublishing=null',
    driver.isPublishing(dir) === false && driver.readPublishing(dir) === null);
}

// ---------------------------------------------------------------- 9. 在途条目过期（0918 新增）
// 背景：条目「发布中」由 item-begin 写出、终态靠 item-end；进程被强杀时（taskkill /F 不给收尾机会）
// item-end 永远不来 ⇒ 卡片**永远显示「发布中」**（0918 用户看到的 25 分钟幽灵卡片）。
// markStale 把「超时且该平台无活跃心跳」的在途条目标成 interrupted——**只标记不改计数**：
// 发没发出去不知道（实测那次其实发出去了），文案必须要求人工核对、别据此重发。
{
  const M = 60 * 1000;
  const mkRun = (agoMs, ent = '示例企业A') => ({
    ent, startedAt: Date.now() - agoMs, finishedAt: null,
    items: [{ itemId: 'x1', platform: 'toutiao', title: 'T', status: 'running', startedAt: Date.now() - agoMs }],
  });

  let rr = [mkRun(5 * M)];
  let oo = feed.markStale(rr, {});
  check('在途 5 分钟 → 不动它（正常发布中）', oo.marked === 0 && rr[0].items[0].status === 'running');
  check('在途 5 分钟的批次不标 stale', !rr[0].stale);

  rr = [mkRun(30 * M)];
  oo = feed.markStale(rr, {});
  check('在途 30 分钟且无活跃心跳 → 标 interrupted',
    oo.marked === 1 && rr[0].items[0].status === 'interrupted');
  check('interrupted 的理由写明「可能已发出、请核对」（别让用户据此重发）',
    /可能已发出/.test(rr[0].items[0].err || ''));
  check('批次级标 stale（页面据此把「进行中」渲染成「已中断」）', rr[0].stale === true);
  check('只标记不改计数（既不算 done 也不算 failed）',
    (rr[0].counts || {}).done === undefined && (rr[0].counts || {}).failed === undefined);

  rr = [mkRun(30 * M)];
  oo = feed.markStale(rr, { activePlatforms: ['示例企业A/toutiao'] });
  check('在途 30 分钟但该平台有活跃发布心跳 → 保留 running（真在发，别误伤）',
    oo.marked === 0 && rr[0].items[0].status === 'running');

  const doneRun = mkRun(30 * M);
  doneRun.finishedAt = Date.now() - 1000;
  doneRun.items[0].status = 'done';
  feed.markStale([doneRun], {});
  check('已结束的批次不会被标 stale', !doneRun.stale);

  // 0921 补：批次级 stale 的判据是 `now - startedAt`（**不是最后一条事件**），而每日批次篇间要休息
  // 5~15 分钟、整批常跑 5 小时以上 ⇒ 休息窗口里"无在途条目 + 已跑超 20 分钟 + 没有 run-end"三条同时成立，
  // 正在跑的批次会被误标「已中断」。页面原先无所谓（反正 `!finished` 恒展开），0921 把「已中断」改成
  // 默认收起后，这个误判就会让正在发布的批次在每次休息时自己折叠——所以批次级也必须看活跃心跳。
  const idleRun = () => {
    const r = mkRun(30 * M);
    r.items[0].status = 'done';        // 上一篇已结束，此刻正在篇间休息
    return r;
  };
  let gap = [idleRun()];
  feed.markStale(gap, { activePlatforms: ['示例企业A/baijiahao'] });
  check('批次跑了 30 分钟、此刻无在途条目、但该企业有活跃发布心跳 → 不标 stale（长批次的篇间休息是常态）',
    !gap[0].stale, JSON.stringify({ stale: gap[0].stale }));
  gap = [idleRun()];
  feed.markStale(gap, { activePlatforms: ['示例企业B/baijiahao'] });
  check('同条件但活跃心跳属于**别的企业** → 照标 stale（企业维度要匹配，别放宽成全局）', gap[0].stale === true);
  gap = [idleRun()];
  gap[0].ent = null;
  feed.markStale(gap, { activePlatforms: ['示例企业A/baijiahao'] });
  check('批次没有企业名（缺 run-begin）→ 仍按原样标 stale（不因为匹配不上就放过）', gap[0].stale === true);

  // 接线：server.js 与页面都要真的用上（否则等于没写）
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'auth-manager', 'server.js'), 'utf8');
  check('server.js 的 feed 端点调用了 feed.markStale', /feed\.markStale\(runs/.test(srvSrc));
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'auth-manager', 'public', 'index-unified.html'), 'utf8');
  check('页面渲染「已中断」态（与「发布中」分开）',
    /'interrupted':/.test(htmlSrc) && /已中断/.test(htmlSrc));
}

// ---------------------------------------------------------------- 10. 「最近失败 / 待处理」并集（0921 新增）
// 背景（0921 用户问「这个最近失败真会记录失败记录吗？」）：面板原先只读 progress.json，
// 而它的键是 企业:itemId:平台、**后写覆盖前写**——0920 搜狐两篇 06:36/06:54 记了 blocked，
// 11:15 用同一批 itemId 补发成功后同键被改写成 done，那次失败在看板上就彻底消失了
// （证据：auth-state/publish-feed.jsonl 里两条 item-end blocked 至今还在，progress.json 里查无）。
// 修法：失败清单改成「事件流失败历史 ∪ progress.json 当前坏态」，被后续成功盖掉的标 recovered。
{
  const D = 86400000;
  const T1 = Date.now() - 3 * D, T2 = Date.now() - 2 * D, T3 = Date.now() - 1 * D;
  // 未实现时返回空数组 → 每条用例各自报红（而不是整个文件崩在 TypeError 上）
  const rf = (...a) => (typeof feed.recentFailures === 'function' ? feed.recentFailures(...a) : []);
  const ev = (o) => Object.assign({ phase: 'item-end', ent: '示例企业A', platform: 'sohu', itemId: 'a1', title: '标题一' }, o);
  const K = (ent, id, pf) => `${ent}:${id}:${pf}`;
  const pg = (k, o) => ({ [k]: Object.assign({ enterprise: k.split(':')[0], ts: T1 }, o) });
  const one = (list, k) => list.find((x) => x.key === k);

  // ① 0920 搜狐真事故：失败被补发盖掉，仍要列出来、并说明已补发
  let r = rf([ev({ ts: T1, status: 'blocked', err: '搜狐未登录: {"code":1211}' }),
              ev({ ts: T2, status: 'done', url: 'https://www.sohu.com/a/1078495065_121336588' })],
             pg(K('示例企业A', 'a1', 'sohu'), { status: 'done', ts: T2, url: 'https://www.sohu.com/a/1078495065_121336588' }));
  check('blocked 后同键补发成功 → 仍然列出（progress.json 已把它盖掉）', r.length === 1, JSON.stringify(r));
  check('标 recovered 并带补发时间', r[0] && r[0].recovered === true && r[0].doneTs === T2);
  check('已补发的行仍保留当时的错误与补发后的链接', r[0] && /1211/.test(r[0].err || '') && /sohu/.test(r[0].doneUrl || ''));
  check('行的 ts 是失败时刻（不是补发时刻）', r[0] && r[0].ts === T1);

  // ② 至今没解决：事件流与 progress.json 各有一条同源记录 → 只能出一行
  r = rf([ev({ ts: T1, status: 'blocked', err: '配额用尽' })],
         pg(K('示例企业A', 'a1', 'sohu'), { status: 'blocked', ts: T1, err: '配额用尽' }));
  check('同一键在事件流与 progress.json 都有 → 只出一行（并集不许变双份）', r.length === 1, JSON.stringify(r.map((x) => x.key)));
  check('没解决的 recovered=false', r[0] && r[0].recovered === false);
  check('source 标明两边都见过', r[0] && r[0].source === 'both');

  // ③ 换机/新装后事件流为空 → 退回 progress.json（原行为，不许因缺事件流而空清单）
  r = rf([], pg(K('示例企业A', 'old1', 'toutiao'), { status: 'retry', ts: T1, err: '存草稿失败 code=7050' }));
  check('事件流为空时仍出 progress.json 的待处理项', r.length === 1 && r[0].source === 'progress', JSON.stringify(r));

  // ④ 什么算失败：retry/failed/blocked/needs-login 都算；done/dryrun-ok/skipped-* 都不算
  for (const s of ['retry', 'failed', 'blocked', 'needs-login']) {
    r = rf([ev({ ts: T1, status: s, err: 'x' })], {});
    check(`${s} 计入失败`, r.length === 1 && r[0].status === s);
  }
  for (const s of ['done', 'dryrun-ok', 'skipped-done', 'skipped-unknown']) {
    r = rf([ev({ ts: T1, status: s })], {});
    check(`${s} 不计入失败`, r.length === 0, JSON.stringify(r));
  }
  r = rf([ev({ ts: T1, phase: 'item-skip', status: 'skipped-done' })], {});
  check('item-skip（幂等跳过）不算失败', r.length === 0);
  r = rf([ev({ ts: T1, phase: 'item-begin' })], {});
  check('过程事件（item-begin/run-begin）不算失败', r.length === 0);

  // ⑤ 同一键反复失败 → 一行，取最后一次
  r = rf([ev({ ts: T1, status: 'retry', err: '第一次' }), ev({ ts: T2, status: 'retry', err: '第二次' })], {});
  check('同键多次失败只留最后一次', r.length === 1 && r[0].ts === T2 && r[0].err === '第二次', JSON.stringify(r));

  // ⑥ 失败→补发→又失败：最后一次失败没被盖住 → 待处理
  r = rf([ev({ ts: T1, status: 'blocked', err: '一' }), ev({ ts: T2, status: 'done' }), ev({ ts: T3, status: 'blocked', err: '二' })], {});
  check('补发后又失败 → 仍算待处理（recovered 只看最后一次失败之后有没有成功）',
    r.length === 1 && r[0].recovered === false && r[0].ts === T3);

  // ⑦ 排序：待处理优先，其后是已补发（否则老的可疑项会被新的一次性成功挤出 20 条）
  r = rf([ev({ ts: T1, ent: '示例企业A', itemId: 'bad', status: 'blocked', err: '没解决' }),
          ev({ ts: T3, ent: '示例企业A', itemId: 'ok', status: 'blocked', err: '已解决' }),
          ev({ ts: T3 + 1000, ent: '示例企业A', itemId: 'ok', status: 'done' })], {});
  check('待处理排在已补发之前（即使时间更早）',
    r.length === 2 && r[0].itemId === 'bad' && r[1].recovered === true, JSON.stringify(r.map((x) => [x.itemId, x.recovered])));

  // ⑧ 截断与企业过滤
  const many = [];
  for (let i = 0; i < 30; i++) many.push(ev({ ts: T1 + i, itemId: 'id' + i, status: 'retry', err: 'e' }));
  check('未解决默认最多 20 条', rf(many, {}).length === 20);
  check('opts.limit 可改上限', rf(many, {}, { limit: 5 }).length === 5);
  r = rf([ev({ ts: T1, ent: '示例企业A', itemId: 'a', status: 'retry' }),
          ev({ ts: T2, ent: '示例企业B', itemId: 'b', status: 'retry' })], {}, { ent: '示例企业B' });
  check('opts.ent 过滤企业（progress 侧同样生效）',
    r.length === 1 && r[0].ent === '示例企业B', JSON.stringify(r));

  // ⑩ 两条配额各算各的（0921 第一版踩的坑：未解决把 20 条窗口占满 → 补发历史一条都进不来，
  //    等于并集白做——用户报的那次搜狐失败照样看不见）
  const crowd = [];
  for (let i = 0; i < 25; i++) crowd.push(ev({ ts: T1 + i, itemId: 'z' + i, status: 'retry', err: 'e' }));
  crowd.push(ev({ ts: T3, itemId: 'sohu1', status: 'blocked', err: '搜狐未登录 1211' }));
  crowd.push(ev({ ts: T3 + 1000, itemId: 'sohu1', status: 'done' }));
  r = rf(crowd, {});
  check('未解决占满 20 条时，已补发的失败仍然列出（并集不许被配额吃掉）',
    !!one(r, K('示例企业A', 'sohu1', 'sohu')), `清单 ${r.length} 条：` + r.map((x) => x.itemId).join(','));
  check('未解决仍受 limit 约束（25 条只留 20）',
    r.filter((x) => !x.recovered).length === 20);
  const hist = [];
  for (let i = 0; i < 30; i++) {
    hist.push(ev({ ts: T1 + i, itemId: 'h' + i, status: 'blocked', err: 'e' }));
    hist.push(ev({ ts: T1 + i + 500, itemId: 'h' + i, status: 'done' }));
  }
  check('已补发单独受 historyLimit 约束（默认 10）',
    rf(hist, {}).filter((x) => x.recovered).length === 10, `${rf(hist, {}).length} 条`);
  check('opts.historyLimit 可改历史配额',
    rf(hist, {}, { historyLimit: 3 }).filter((x) => x.recovered).length === 3);

  // ⑪ 补发链接去掉查询串再给页面（公众号后台 URL 形如 …/appmsg?…&token=REDACTED
  //    看板是要截图给人看的，把 token 渲染进去＝把凭据贴到图上）
  r = rf([ev({ ts: T1, itemId: 'wx1', platform: 'weixin', status: 'retry', err: 'e' }),
          ev({ ts: T2, itemId: 'wx1', platform: 'weixin', status: 'done',
               url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit&appmsgid=100002445&token=REDACTED' })], {});
  check('已补发的链接剥掉查询串（token 不得进看板）',
    r.length === 1 && r[0].doneUrl === 'https://mp.weixin.qq.com/cgi-bin/appmsg' && !/token/.test(JSON.stringify(r[0])),
    JSON.stringify(r[0] && r[0].doneUrl));
  r = rf([ev({ ts: T1, itemId: 's1', status: 'blocked', err: 'e' }),
          ev({ ts: T2, itemId: 's1', status: 'done', url: 'https://www.sohu.com/a/1078495065_121336588' })], {});
  check('无查询串的公开文章页原样保留（否则这条信息就没用了）',
    r.length === 1 && r[0].doneUrl === 'https://www.sohu.com/a/1078495065_121336588', JSON.stringify(r[0] && r[0].doneUrl));

  // ⑨ 脏数据不许崩（接口是只读看板，宁可少一条也不能 500）
  let ok = true;
  try {
    rf([null, { ts: 'abc' }, { ts: T1, phase: 'item-end', status: 'retry' }], // 缺 ent/itemId/platform
       { '脏键': '不是对象', '示例企业A:a1:sohu': null, '': { status: 'retry', ts: T1 } }, {});
    rf(null, null, null);
  } catch (e) { ok = false; console.log('   抛错: ' + e.message); }
  check('脏事件/脏断点/缺参数都不抛错', ok);
  r = rf([{ ts: T1, phase: 'item-end', ent: '示例企业A', platform: 'sohu', status: 'retry', err: '无 itemId' }], {}, {});
  check('缺 itemId 的事件按 企业::平台 归并，不静默丢弃', r.length === 1, JSON.stringify(r));
}

// ---------------------------------------------------------------- 11. 接线（改了函数但没人调 = 白改）
{
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'auth-manager', 'server.js'), 'utf8');
  check('/api/publish/summary 走 feed.recentFailures（不再直接扫 progress.json 出失败清单）',
    /feed\.recentFailures\(/.test(srvSrc));
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'auth-manager', 'public', 'index-unified.html'), 'utf8');
  check('页面渲染「已补发成功」态', /已补发/.test(htmlSrc) && /recovered/.test(htmlSrc));
  check('页面折叠标题不再只声称 progress.json',
    !/最近失败 \/ 待处理（progress\.json 最近/.test(htmlSrc));
}

fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n结果: ${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
