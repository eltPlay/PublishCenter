#!/usr/bin/env node
/**
 * test-shunqi-quota-defer.js —— 「当日额度用尽 ⇒ 延后到次日重投」的回归（1112 新增）
 *
 * 为什么要有：1112 离线实跑 17 条候选文案（临时文件/probe_classify_1112.js）抓到一条静默丢产路径——
 * 顺企的额度提示只要混进「审核」「限流」二字，`state.classify` 就判 blocked；而 config 给顺企打了
 * `noRepublishBlocked` ⇒ blocked 是终态、`collectPending` 永不重投 ⇒ 隔天额度恢复了也不发。
 * 夜间班 22:05 起哨、当天额度只剩几十篇，撞上限是**常态**不是意外。
 *
 * 这份测试钉住三件事：① 文案判据（quotaLike）；② 开关面（只有 config 显式开了 quotaDeferrable 的平台生效，
 * 其余 15 个平台一字不变）；③ 延后只在**当天**生效、次日自动回待发面（不是新造的终态）。
 *
 * 用法：runtime\node\node.exe publish-pipeline\scripts\test-shunqi-quota-defer.js
 * 退码：0＝全过；1＝有失败。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const state = require(path.join(ROOT, 'publish-pipeline', 'lib', 'state.js'));
const { collectPending, localDate } = require(path.join(ROOT, 'publish-pipeline', 'lib', 'sq-pub-dispatch.js'));
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'publish-pipeline', 'config.json'), 'utf8'));

let passed = 0, failed = 0;
function check(name, fn) {
  return (async () => {
    try { fn(); console.log('  ok   ' + name); passed++; }
    catch (e) { console.log('  FAIL ' + name + ' — ' + e.message); failed++; }
  })();
}
function assert(c, m) { if (!c) throw new Error(m); }
function eq(a, b, m) { if (a !== b) throw new Error(m + '（期望 ' + b + '，实际 ' + a + '）'); }

(async () => {
  // ── ① 文案判据：17 条候选里被离线实跑点名的形状，逐条钉住 ──
  const DEFER_YES = [
    '顺企网发布被拒: 今日发布数量已达上限',
    '顺企网发布被拒: 今日已达上限，请明日再试',
    '发布失败: 今日剩余条数为 0',
    '发布失败: 超出每日发布上限',
    '发布失败: 当日发布条数已用完，请明日再发布',
    '发布失败: 还可发布数量为 0',
    '发布失败: 积分不足，请充值后发布',
    // 下面三条是**修复目标**：1112 之前会被 classify 判成 blocked 终态
    '顺企网发布被拒: 今日发布已达上限，相关稿件正在审核中',
    '发布失败: 您有稿件审核中，今日发布已达上限',
    '顺企网发布被拒: 今日发布触发限流',
  ];
  const DEFER_NO = [
    '顺企网发布被拒: 标题中含有价格信息，请填写报价信息，[收费]',   // 改题交人工，不是额度
    '顺企网发布被拒: 分类选择错误',                                  // 类目错配交类目门/人工
    '发布失败: 需要登录，请到授权中心重新扫码',                      // 真·人工项，永远优先
    '发布失败: 出现验证码，请人工完成',                              // 同上
    'blocked:快手图文标题+正文 520 字超 500 上限,请创作侧出短版后再发', // 「上限」但属字数超限，且未开开关
    '产品添加成功请等待审核推送百度',                                // 成功文案（1022 误判那条），不该当额度
    '顺企网提交后列表未命中新增 ID(可能审核中或提交未生效,判据=none)',  // 审核时滞，交人工核对
    '未找到标题输入框(input[placeholder*="禁止特殊符号"])；页面=https://cp.11467.com/home/product/index；input数=90；可见文字=会员中心 📅 19 今日剩余 📊 20 每日上限 ✅ 2171 还可发布；若文字含「已存在/重复/上限」按页内提示处置',  // 1201：UI失败dump含额度词，不是真额度
    '',
  ];
  await check('① quotaLike：' + DEFER_YES.length + ' 条额度类文案应判延后', () => {
    for (const m of DEFER_YES) assert(state.quotaLike(m) === true, '漏判延后：' + m);
  });
  await check('② quotaLike：' + DEFER_NO.length + ' 条非额度/人工项不得判延后', () => {
    for (const m of DEFER_NO) assert(state.quotaLike(m) === false, '误判延后：' + m);
  });
  await check('③ classify：额度/人工/核验未命中判 blocked，类目错配判 failed（延后判据在它之前）', () => {
    eq(state.classify(new Error('今日发布已达上限，稿件审核中'), '今日发布已达上限，稿件审核中'), 'blocked',
      '审核类必须 blocked，defer 由 index.js 在调用它**之前**截走');
    eq(state.classify(new Error('需要登录'), '需要登录'), 'blocked', '登录项必须是 blocked');
    eq(state.classify(new Error('分类选择错误'), '分类选择错误'), 'failed', '类目错配不该变');
    // 1124：核验未命中＝必须人工核对，判 failed 会进 dispatch 待发面被反复重投（重复投稿）
    eq(state.classify(new Error('顺企网提交后列表只命中同前缀旧稿、没有新增 ID —— 不能证明本次发布成功（旧实现会把旧稿当新稿）。回执: 未捕获到报错文案。请人工到后台列表核对'), ''),
      'blocked', '核验未命中类必须 blocked（fail 会被 worker 每轮重投）');
  });

  // ── ④ 开关面：只有显式开了 quotaDeferrable 的平台生效 ──
  await check('④ config 开关面＝只开顺企，其余平台不带该键', () => {
    const on = Object.entries(CFG.platforms).filter(([, p]) => p && p.quotaDeferrable).map(([k]) => k);
    eq(on.length, 1, '开了 quotaDeferrable 的平台不止一个：' + on.join(','));
    eq(on[0], 'shunqi', '开开关的平台应是 shunqi');
    assert(CFG.platforms.sohu && !CFG.platforms.sohu.quotaDeferrable, '搜狐不该被顺带开（它的额度报错历史上判 retry）');
    assert(CFG.platforms.shunqi.noRepublishBlocked === true, '顺企的 noRepublishBlocked 必须还在（本改动不碰它）');
  });

  // ── ⑤ collectPending：延后只在当天有效，次日自动回待发面 ──
  const TODAY = '2026-11-12', TOMORROW = '2026-11-13', YESTERDAY = '2026-11-11';
  const dir = path.join(ROOT, '临时文件', 'quota-defer-fixture');
  fs.mkdirSync(dir, { recursive: true });
  const mkBatch = (name, items) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(items), 'utf8'); return f; };
  const noLock = () => false;

  const b1 = mkBatch('b1.json', [
    { id: 'i-defer-today', enterprise: '示例企业A' },
    { id: 'i-defer-yday', enterprise: '示例企业A' },
    { id: 'i-fresh', enterprise: '示例企业A' },
    { id: 'i-blocked', enterprise: '示例企业A' },
  ]);

  await check('⑤ 当天 quotaDefer＝今天 ⇒ 这轮不撞（同账号仍可发别的条目）', () => {
    const prog = {
      '示例企业A:i-defer-today:shunqi': { status: 'retry', quotaDefer: TODAY },
      '示例企业A:i-defer-yday:shunqi': { status: 'retry', quotaDefer: YESTERDAY },
      '示例企业A:i-blocked:shunqi': { status: 'blocked' },
    };
    const tasks = collectPending([b1], prog, noLock, TODAY);
    eq(tasks.length, 1, '同账号多批次只发一个，应剩 1 个任务');
    eq(tasks[0].ent, '示例企业A', '账号');
    // 待投数＝4 条 - 今天延后 1 - 昨天延后不算(已过期) - blocked 1 - done 0 ＝ 2（i-defer-yday + i-fresh）
    eq(tasks[0].remaining, 2, '昨天的延后条目今天该回到待发面，实际 remaining=' + tasks[0].remaining);
  });

  await check('⑥ 到了明天，今天延后的条目自动重新可发（不靠定时器、不靠人工）', () => {
    const prog = { '示例企业A:i-defer-today:shunqi': { status: 'retry', quotaDefer: TODAY } };
    const tToday = collectPending([b1], prog, noLock, TODAY);
    const tNext = collectPending([b1], prog, noLock, TOMORROW);
    const cnt = (ts) => ts.reduce((a, t) => a + t.remaining, 0);
    assert(cnt(tNext) > cnt(tToday), '次日待投数没变大＝defer 变成了新终态，这是本次改动最不该出现的后果');
  });

  await check('⑦ done / blocked 仍然跳过（本次不放宽断点续发判据）', () => {
    const prog = {
      '示例企业A:i-defer-today:shunqi': { status: 'done' },
      '示例企业A:i-defer-yday:shunqi': { status: 'blocked' },
      '示例企业A:i-fresh:shunqi': { status: 'blocked' },
      '示例企业A:i-blocked:shunqi': { status: 'blocked' },
    };
    eq(collectPending([b1], prog, noLock, TODAY).length, 0, '全终态时不该派任务');
  });

  await check('⑧ quotaDefer 写成未来日期（异常值）也不会把条目永久卡死', () => {
    const prog = { '示例企业A:i-defer-today:shunqi': { status: 'retry', quotaDefer: '2099-01-01' } };
    const ts = collectPending([b1], prog, noLock, TODAY);
    eq(ts.length, 1, '未来日期不该匹配今天');
    eq(ts[0].remaining, 4, '四条都该回到待发面（延后串对不上今天＝等同没延后），实际=' + ts[0].remaining);
  });

  await check('⑨ localDate 用本地日而不是 UTC 日（顺企网额度按 Asia/Shanghai 重置）', () => {
    const d = new Date(2026, 10, 12, 0, 5, 0);   // 本地 11-12 凌晨 00:05
    eq(localDate(d), '2026-11-12', '凌晨刚过零点必须算新一天，否则延后会多跳一天');
    const e = new Date(2026, 10, 11, 23, 55, 0);
    eq(localDate(e), '2026-11-11', '零点前必须算旧一天');
  });

  await check('⑩ 适配器现场定性（结构断言，防回退）：shunqi.v4.js 拒收点都接了 quotaLike 并带标记抛出（当前 4 处）', () => {
    // 为什么钉这条：额度提示若不含旧的拒收词，草稿路径会 return mode:'draft'（上层当已保存待确认），
    // 发布路径会落到「列表未命中新增 ID(可能审核中)」→ blocked 终态（顺企 noRepublishBlocked）＝静默丢稿。
    // 本条只保证接线在；端到端要等顺企真报一次额度，届时按实际文案复核（未验证，别当已验证）。
    const ad = fs.readFileSync(path.join(ROOT, 'publish-pipeline', 'platforms', 'shunqi.v4.js'), 'utf8');
    eq(ad.split('e.quotaLike = true').length - 1, 4, '带标记抛出当前 4 处（草稿＋发布＋新增校验路径）');
    assert(ad.includes("require('../lib/state.js')"), '适配器没 require state.js，quotaLike 调不到');
    assert(ad.includes('请选择图片|不能为空|请填写|请上传|失败|错误'), '草稿原拒收正则丢失（延后不许吞掉类目/必填类拒收）');
    assert(ad.includes('失败|错误|禁止|违规|不能|请|必须'), '发布原拒收正则丢失');
    const ix = fs.readFileSync(path.join(ROOT, 'publish-pipeline', 'index.js'), 'utf8');
    assert(/quotaDefer[\s\S]{0,300}e\.quotaLike/.test(ix), 'index.js 没把适配器的 e.quotaLike 接进延后判据');
    assert(/quotaDeferrable/.test(ix), 'index.js 丢了平台开关（会变成全平台生效）');
  });

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('test-shunqi-quota-defer：' + passed + ' 通过 / ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})();
