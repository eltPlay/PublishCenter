#!/usr/bin/env node
// test-state-dirty-keys.js —— lib/state.js「脏键追踪」回归测试（0917 progress 并发覆盖事故的钉子）
//
// 事故回放（0917 实测）：示例企业A重试批次 08:03–08:06 把 B站/头条/CSDN 3 篇置 done，被 07:59 启动、
// 08:21 才写回的示例企业B批次按旧快照盖回 retry——旧 save() 的 Object.assign({}, disk, state) 会把
// 「自己启动时读到的别家旧值」原样写回磁盘。修法=load 留深拷贝快照、save 只写脏键。
// 本测试钉住：①事故场景必须不再复现 ②快照不能被调用方原地改穿（别名坑）③脏键每次 save
// 都重写（rename 竞态自愈）④9876 的 load→改一键→save 模式 ⑤新键写入、他键保留。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-state-dirty-keys.js   （已接进 selfcheck「1l」节）
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const state = require('../lib/state');
// 1130：清理走容忍式——宿主 safe-delete 按「单轮删除量」拦批删（整轮自检后半段必然触发），
// 而本文件的清理在**模块作用域**执行 ⇒ 抛异常＝整个文件崩、11 条断言一条都没跑就判红。
const { rmrfTolerant } = require('./test-cleanup');

const TMP = path.join(os.tmpdir(), `_state_test_${process.pid}`);
rmrfTolerant(TMP, 'state 测试临时目录');
fs.mkdirSync(TMP, { recursive: true });
const F = path.join(TMP, 'progress.json');
const rd = () => JSON.parse(fs.readFileSync(F, 'utf8'));
let pass = 0;

// ── ① 0917 事故场景：并发批次互不覆盖（本修复的主断言） ─────────────────────
{
  fs.writeFileSync(F, JSON.stringify({
    '示例企业A:k1:bilibili': { status: 'retry' },
    '示例企业B:k2:weibo': { status: 'retry' },
  }));
  // 「示例企业A进程」：index.js 模式——启动时 load 一次，整批持有内存态
  const yunyi = state.load(F);
  yunyi['示例企业A:k1:bilibili'] = { status: 'done', url: 'cv53041173', ts: 1 };
  // 「示例企业B进程」在此期间把它自己的键写上了磁盘（并发批次）
  fs.writeFileSync(F, JSON.stringify({
    '示例企业A:k1:bilibili': { status: 'retry' },
    '示例企业B:k2:weibo': { status: 'done', url: 'M123', ts: 2 },
  }));
  // 示例企业A批次收尾写回——旧实现会把示例企业B的 done 盖回 retry（事故本体）
  state.save(F, yunyi);
  const d = rd();
  assert.strictEqual(d['示例企业A:k1:bilibili'].status, 'done', '①示例企业A自己的键要写上');
  assert.strictEqual(d['示例企业B:k2:weibo'].status, 'done', '①示例企业B并发的 done 不许被旧快照盖回（0917 事故）');
  pass++;
}

// ── ② 快照是深拷贝：调用方原地改返回值，save 必须识别为脏键（别名坑） ──────
{
  const f2 = path.join(TMP, 'alias.json');
  fs.writeFileSync(f2, JSON.stringify({ a: { status: 'retry' } }));
  const v = state.load(f2);
  v.a.status = 'done';                      // 原地改嵌套值（不是整键替换）
  state.save(f2, v);
  assert.strictEqual(JSON.parse(fs.readFileSync(f2, 'utf8')).a.status, 'done', '②原地修改必须落盘（快照被别名=检测失效）');
  const v2 = state.load(f2);
  state.save(f2, v2);                       // 什么都不改再 save 一遍
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f2, 'utf8')), { a: { status: 'done' } }, '②无脏键时磁盘原样（多余写入也没有）');
  pass++;
}

// ── ③ 自愈：脏键每次 save 都重写（上一轮输给 rename 竞态会被下一次补回） ────
{
  const f3 = path.join(TMP, 'heal.json');
  fs.writeFileSync(f3, JSON.stringify({}));
  const v = state.load(f3);
  v.k = { status: 'done' };
  state.save(f3, v);
  // 模拟竞态丢失：另一进程恰好在我们 rename 前后抢先写盘、我们的更新被顶掉
  fs.writeFileSync(f3, JSON.stringify({ other: { status: 'done' } }));
  state.save(f3, v);                        // 同一份内存态再 save（index.js 每篇后都会 save）
  const d = JSON.parse(fs.readFileSync(f3, 'utf8'));
  assert.strictEqual(d.k.status, 'done', '③脏键须自愈重写（对比 load 快照而非上次 save）');
  assert.strictEqual(d.other.status, 'done', '③别人的键不因自愈被抹掉');
  pass++;
}

// ── ④ 9876 模式：load→改一键→save，两个回合先后落盘 ────────────────────────
{
  const f4 = path.join(TMP, 'server.json');
  fs.writeFileSync(f4, JSON.stringify({}));
  let prog = state.load(f4);
  prog['示例企业A:i1:weixin'] = { status: 'done', source: '9876' };
  state.save(f4, prog);
  prog = state.load(f4);                    // 下一单前重新 load（server.js 每次回写前都 load）
  prog['示例企业B:i2:weibo'] = { status: 'done', source: '9876' };
  state.save(f4, prog);
  const d = JSON.parse(fs.readFileSync(f4, 'utf8'));
  assert.ok(d['示例企业A:i1:weixin'] && d['示例企业B:i2:weibo'], '④两个回合的键都要在');
  pass++;
}

// ── ⑤ 新键写入；磁盘上进程没见过的键原样保留 ──────────────────────────────
{
  const f5 = path.join(TMP, 'newkey.json');
  fs.writeFileSync(f5, JSON.stringify({ legacy: { status: 'done', ts: 0 } }));
  const v = state.load(f5);
  v['示例企业A:new:p'] = { status: 'done' };
  state.save(f5, v);
  const d = JSON.parse(fs.readFileSync(f5, 'utf8'));
  assert.strictEqual(d['示例企业A:new:p'].status, 'done', '⑤新键要写入');
  assert.strictEqual(d.legacy.status, 'done', '⑤没动过的旧键原样保留');
  pass++;
}

// ── ⑥ 文件不存在/损坏：save 只落脏键、不整文件覆盖（load 的兜底语义不变） ──
{
  const f6 = path.join(TMP, 'fresh.json');
  const v = state.load(f6);                 // 文件不存在 → {}
  v.a = { status: 'done' };
  state.save(f6, v);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f6, 'utf8')), { a: { status: 'done' } }, '⑥全新文件只含脏键');
  pass++;
}

// ── ⑧ 损坏的账本：load 必须抛，不得当成空账本继续跑（1014 加固） ────────────
// 症状：progress.json 被写坏时旧实现 catch(e){} 回 {}，index.js 于是认为「一篇都没发过」，
// 整批**重复对外发布**——发布是不可撤回的动作，这一档必须 fail-closed。
{
  const f8 = path.join(TMP, 'corrupt.json');
  fs.writeFileSync(f8, '{"a": {"status": "done"},  <-- 半截 JSON');
  assert.throws(() => state.load(f8), /断点账本损坏/, '⑧load 遇损坏 JSON 要抛（不得当 {}）');
  pass++;
}

// ── ⑨ 损坏的磁盘账本：save 必须抛且**一个字节都不改**（别家的键不许被抹） ───
{
  const f9 = path.join(TMP, 'corrupt-save.json');
  const bytes = JSON.stringify({ '示例企业B:k9:weibo': { status: 'done' } });
  fs.writeFileSync(f9, bytes);
  const v9 = state.load(f9);                       // load 时文件还是好的
  v9['示例企业A:k8:toutiao'] = { status: 'done' };   // 本进程新增一个脏键
  fs.writeFileSync(f9, '{ 坏掉了');                  // 期间被第三方写坏
  assert.throws(() => state.save(f9, v9), /断点账本损坏/, '⑨save 遇坏盘要抛');
  assert.strictEqual(fs.readFileSync(f9, 'utf8'), '{ 坏掉了', '⑨抛错后磁盘字节原样（绝不以空表落盘抹掉他键）');
  assert.strictEqual(fs.readdirSync(TMP).filter((n) => n.includes('.tmp-')).length, 0, '⑨失败不留 tmp 残件');
  pass++;
}

// ── ⑩ 非 ENOENT 的读失败（用目录冒充账本 → EISDIR）：load/save 都抛 ─────────
// 只有「文件还不存在」（首跑）才是合法的空账本；EBUSY/EPERM/EISDIR 这类一律判死。
{
  const f10 = path.join(TMP, 'not-a-file.json');
  fs.mkdirSync(f10, { recursive: true });
  assert.throws(() => state.load(f10), /读取失败/, '⑩load 遇非 ENOENT 的读失败要抛');
  assert.throws(() => state.save(f10, { a: { status: 'done' } }), /读取失败/, '⑩save 遇非 ENOENT 的读失败要抛');
  fs.rmSync(f10, { recursive: true, force: true });
  pass++;
}

// ── ⑪ 1102 P0：拿锁后二次 load 不得重置快照（别家 done 被盖回 retry） ───
// 旧实现每次 load 都重置快照：index.js 拿发布锁后为了复查又 load 一次，内存里的 prog
// 仍是批次启动时的旧值 ⇒ 别家在这期间写的 done 与内存旧值不同，被当成本进程脏键写回。
{
  const f11 = path.join(TMP, 'reload-snapshot.json');
  const put = (o) => fs.writeFileSync(f11, JSON.stringify(o));
  const get = () => JSON.parse(fs.readFileSync(f11, 'utf8'));
  put({ '乙企业:item1:sohu': { status: 'retry' } });
  const mem = state.load(f11);                        // 批次启动时读到 retry
  put({ '乙企业:item1:sohu': { status: 'done' }, '别家:item9:weibo': { status: 'done' } });
  state.load(f11);                                    // 旧实现：这里把快照重置成磁盘现状
  mem['本企业:item2:sohu'] = { status: 'done' };
  state.save(f11, mem);
  assert.strictEqual(get()['乙企业:item1:sohu'].status, 'done',
    '⑪二次 load 不许把别家 done 变成本进程脏键（否则 save 会盖回 retry）');
  assert.strictEqual(get()['本企业:item2:sohu'].status, 'done', '⑪本进程的新键照常落盘');
  assert.strictEqual(get()['别家:item9:weibo'].status, 'done', '⑪别家另一键也不受牵连');

  // peek 是只读复查：读得到最新磁盘内容，但不碰快照
  const f11b = path.join(TMP, 'peek.json');
  put({ '甲:item1:sohu': { status: 'retry' } });
  const mem2 = state.load(f11b);
  fs.writeFileSync(f11b, JSON.stringify({ '甲:item1:sohu': { status: 'done' } }));
  assert.strictEqual(state.peek(f11b)['甲:item1:sohu'].status, 'done', '⑪peek 读到最新盘面');
  mem2['甲:item2:sohu'] = { status: 'done' };
  state.save(f11b, mem2);
  assert.strictEqual(get2(f11b)['甲:item1:sohu'].status, 'done', '⑪peek 之后 save 也不覆盖别家');
  function get2(f) { return JSON.parse(fs.readFileSync(f, 'utf8')); }
  pass++;
}

// ── ⑦ 收尾卫生：不留 tmp 残件 ─────────────────────────────────────────────
{
  const leftovers = fs.readdirSync(TMP).filter((n) => n.includes('.tmp-'));
  assert.strictEqual(leftovers.length, 0, '⑦不留 tmp 残件');
  pass++;
}

rmrfTolerant(TMP, 'state 测试临时目录');
console.log(`test-state-dirty-keys：${pass}/11 通过（0917 并发覆盖钉子 + 1014 fail-closed 三档 + 1102 二次 load）`);
process.exit(pass === 11 ? 0 : 1);
