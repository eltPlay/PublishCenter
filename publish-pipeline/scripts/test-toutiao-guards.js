#!/usr/bin/env node
// test-toutiao-guards.js —— 头条侧四道闸的回归测试（1020 起 A~D，1026 加 E）
//   A. toutiao-republish.js 的模式判定：补发必须 config=true + 显式 --republish（--report-only 互斥）
//   B. 改写稿硬门：同题/同文/残稿一律拒；真改写放行
//   C. check_toutiao_dup.js：近 30 天同题/高相似判负；窗口外、别家企业、别的平台不算
//   D. 接线：index.js 自动路径固定 --report-only；-bf 生成点在两道门之后；每日门禁命令在 cron 正本里
//   E. 正文配图退避重试（1026）：瞬时拒绝会自愈、失败日志带平台原始返回、降级不外溢异常；
//      含变异例 E7（retries=0 只传一次）与 E11~E13 源码接线断言——摘掉重试，本组立刻红。
// 判据本身在 lib/toutiao-title.js（与写稿侧同源）与 platforms/toutiao.v4.js，这里只验「门能红、红线接对了」。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { decideRepublishMode, validateRewrites } = require('./toutiao-republish');
const { judge } = require('./check_toutiao_dup');

const WS = path.resolve(__dirname, '..', '..');
let total = 0;
let pass = 0;
function check(name, cond, detail) {
  total++;
  if (cond) { pass++; console.log('  PASS ' + name); }
  else console.log('  FAIL ' + name + (detail ? ' —— ' + detail : ''));
}
function group(t) { console.log('\n' + t); }

// ---------- A. 补发模式 ----------
group('A. 补发模式（config + 显式 --republish 双钥匙）');
const off = { toutiaoRepublish: false };
const on = { toutiaoRepublish: true };
check('config=false + 无参数 → 只核验', decideRepublishMode([], off).reportOnly === true);
check('config=false + --report-only → 只核验', decideRepublishMode(['--report-only'], off).reportOnly === true);
check('config=false + 仅 --republish → 仍只核验（配置没允许）', decideRepublishMode(['--republish'], off).reportOnly === true);
check('config=true + 无参数 → 仍只核验（必须显式 --republish）', decideRepublishMode([], on).reportOnly === true);
check('config=true + --republish → 允许补发', decideRepublishMode(['--republish'], on).republish === true);
check('config 缺失 + --republish → 只核验', decideRepublishMode(['--republish'], {}).reportOnly === true);
check('两个开关同时出现 → 报错', !!decideRepublishMode(['--republish', '--report-only'], on).error);
check('原因串可读（排障用）', decideRepublishMode([], on).reason === 'need-explicit--republish');

// ---------- B. 改写稿硬门 ----------
group('B. 改写稿硬门（标题必须换、正文必须改写）');
const oldBody = '这是原标题对应的原文正文。'.repeat(40);
const item = { id: 'yy-test-1', title: '一句带前提的说法被摘成无条件承诺的三条路径', content: oldBody };
const goodTitle = '为什么限定条件总在传播里消失';
const goodBody = '改写后的稿子换了叙述顺序：先说现象，再说三条成因，最后给出写法建议。'.repeat(30);
check('缺这一篇 → 拒', validateRewrites([item], {}).ok === false);
check('同标题 → 拒', validateRewrites([item], { [item.id]: { title: item.title, content: goodBody } }).ok === false);
check('标题只加尾巴（包含原题）→ 拒', validateRewrites([item], { [item.id]: { title: item.title + '（续）', content: goodBody } }).ok === false);
check('正文照抄 → 拒', validateRewrites([item], { [item.id]: { title: goodTitle, content: oldBody } }).ok === false);
check('正文轻度删改（Dice ≥0.95）→ 拒', validateRewrites([item], { [item.id]: { title: goodTitle, content: oldBody.replace('三条', '三个') } }).ok === false);
check('残稿（<200 字）→ 拒', validateRewrites([item], { [item.id]: { title: goodTitle, content: '太短了。'.repeat(20) } }).ok === false);
const okRw = validateRewrites([item], { [item.id]: { title: goodTitle, content: goodBody } });
check('真改写 → 放行', okRw.ok === true);
check('放行时输出使用新标题与新正文', okRw.applied.get(item.id).title === goodTitle && okRw.applied.get(item.id).content === goodBody);

// ---------- C. 30 天查重 ----------
group('C. 30 天查重（同题/高相似判负；窗口/企业/平台边界不误伤）');
const target = '20261020';
const A = (date, title, enterprise = '示例企业A', file = title + '-' + date + '.md') => ({ date, title, enterprise, file });
const base = [
  A('20261020', '一句带前提的说法被摘成无条件承诺'),
  A('20261020', '私域里 AI 导购答不准，排查先看这三处'),
  A('20260920', '一句带前提的说法被摘成无条件承诺'),                  // 第 30 天（窗口内）
  A('20260915', '私域里 AI 导购答不准排查通常先看三个地方'),          // 35 天前（窗口外）
];
let r = judge(base, { date: target, enterprise: '示例企业A', days: 30, threshold: 0.75 });
check('30 天前同题 → 判负', r.errors.some((e) => e.otherDate === '20260920' && e.same === true));
check('35 天前同题 → 窗口外不判负', !r.errors.some((e) => e.otherDate === '20260915'));
r = judge([A('20261020', '企业内容被 AI 引用的三个前提'), A('20261001', '企业内容被 AI 引用的三个关键前提')],
  { date: target, enterprise: '示例企业A', days: 30, threshold: 0.75 });
check('换两个字的同题稿（高相似）→ 判负', r.errors.length === 1 && r.errors[0].same === false && r.errors[0].sim >= 0.75);
r = judge([A('20261020', '企业内容被 AI 引用的三个前提'), A('20261001', '不同主题的另一篇稿子')],
  { date: target, enterprise: '示例企业A', days: 30, threshold: 0.75 });
check('不同主题 → 放行', r.errors.length === 0);
r = judge([A('20261020', '一句带前提的说法被摘成无条件承诺'), A('20260920', '一句带前提的说法被摘成无条件承诺', '示例企业B')],
  { date: target, enterprise: '示例企业A', days: 30, threshold: 0.75 });
check('别家企业同题 → 不算（按企业隔离）', r.errors.length === 0);
r = judge([A('20261020', '同一句标题'), A('20261020', '同一句标题')],
  { date: target, enterprise: '示例企业A', days: 30, threshold: 0.75 });
check('今日两篇互相同题 → 判负', r.errors.length >= 1 && r.errors[0].kind === 'same-day');
r = judge([A('20261020', '一句带前提的说法被摘成无条件承诺'), A('20260920', '一句带前提的说法被摘成无条件承诺')],
  { date: target, enterprise: '示例企业A', days: 29, threshold: 0.75 });
check('窗口缩到 29 天 → 第 30 天的稿子不再对照', r.errors.length === 0);

// ---------- D. 接线 ----------
group('D. 接线（门必须真的被调用）');
const rpSrc = fs.readFileSync(path.join(__dirname, 'toutiao-republish.js'), 'utf8');
const idxSrc = fs.readFileSync(path.join(WS, 'publish-pipeline', 'index.js'), 'utf8');
const cfgSrc = fs.readFileSync(path.join(WS, 'publish-pipeline', 'config.json'), 'utf8');
// 1203 起 app 侧 prompt 是薄 handoff 壳层，门禁命令不在 prompt 里，而在 daily-plan.json；
// 每日门禁命令链＝daily-plan.json（yunyi.gates）→ run_gates.js → check_toutiao_dup.js。
const planSrc = fs.readFileSync(path.join(WS, 'publish-pipeline', 'cron', 'daily-plan.json'), 'utf8');
const gatesSrc = fs.readFileSync(path.join(WS, 'publish-pipeline', 'scripts', 'run_gates.js'), 'utf8');
check('index.js 自动核验固定 --report-only', idxSrc.includes("const extra = ['--report-only'];"));
check('index.js 不再按 toutiaoRepublish 决定是否补发', !idxSrc.includes('cfg.toutiaoRepublish === false ? '));
const iAssert = rpSrc.indexOf('if (!MODE.republish) throw');
const iRewrite = rpSrc.indexOf('validateRewrites(todo.map');
const iBf = rpSrc.indexOf("+ '-bf' + n");
check('-bf 生成点在「非补发断言」之后', iAssert > 0 && iAssert < iBf, 'assert=' + iAssert + ' bf=' + iBf);
check('-bf 生成点在改写稿硬门之后', iRewrite > 0 && iRewrite < iBf, 'rewrite=' + iRewrite + ' bf=' + iBf);
check('脚本读 config.json（loadConfig）', rpSrc.includes('loadConfig()') && rpSrc.includes('decideRepublishMode(argv, CFG)'));
// 1111 用户定：补发通道常备（真补发仍需手动 --republish + --rewrite 三条件齐），config 层
// 不再要求缺省 false——「自动路径永不替人补发」由上面两条 report-only 断言钉死；本条改钉
// 「true 必须带注记」，防止谁没留话就裸开这个键。
check('config 补发键为 true 时必须带注记（1111 定：明示授权，不许裸开）',
  !/"toutiaoRepublish":\s*true/.test(cfgSrc) || /"_toutiaoRepublishNote"/.test(cfgSrc));
// 1209 修：旧断言读 app 侧薄 prompt 找 check_toutiao_dup.js，但 1203 薄 handoff 后 prompt
// 只剩编排壳、命令已收进 daily-plan.json ⇒ 断言过时。改钉真实命令链：daily-plan 的每日门禁
// 必须走 run_gates.js，而 run_gates.js 必须调 check_toutiao_dup.js（任一环摘掉这条就红）。
const planGate = ((JSON.parse(planSrc).sections || []).find((s) => s.id === 'yunyi.gates') || {}).commands || [];
check('cron 正本的每日门禁已接 check_toutiao_dup.js（daily-plan→run_gates 链路）',
  planGate.some((c) => (c.args || []).some((x) => /run_gates\.js$/.test(String(x))))
  && gatesSrc.includes('check_toutiao_dup.js'));

// ---------- C15. 状态脚本 stdout 尾部混日志时仍能解析（1029 根因回归） ----------
// 现场形状（1029 06:41 那次）：实例掉线 → 兜底自拉 → 打印前导日志 → 输出 JSON → 再打印收尾日志。
// 旧写法 `JSON.parse(txt.slice(i))` 把收尾日志一起塞进解析器 ⇒ 抛
// "Additional text encountered after finished reading JSON content" ⇒ 误报 backend-list-unreadable。
group('C15. --json 输出尾部混入日志时的解析（backend-list-unreadable 误报根因）');
const { extractJsonObject } = require('./toutiao-republish');
const withTail = '  实例不在（connect ECONNREFUSED 127.0.0.1:9231）→ 兜底自拉头条实例\n'
  + '  ✅ 兜底实例已拉起（:9231，无头=true），继续体检\n'
  + '{"articles":[{"id":"7401","verdict":"public"},{"id":"7402","verdict":"unpublic"}],"blocked":false}\n'
  + '   收尾：关工作页 1 个，保活空白页 1 个\n';
const p1 = extractJsonObject(withTail);
check('JSON 后跟收尾日志仍能解析（旧写法在这里抛 bad-json）', !!p1 && p1.articles.length === 2, JSON.stringify(p1));
check('前导日志不影响（能跳过非 JSON 行）', !!p1 && p1.blocked === false);
check('纯 JSON 不受影响', (extractJsonObject('{"a":1}') || {}).a === 1);
check('无 JSON 时返回 null（报 no-json，不冒充解析成功）', extractJsonObject('只有日志没有对象') === null);
check('花括号不闭合返回 null', extractJsonObject('{"a":1') === null);
check('字符串内的花括号不破坏配平', (extractJsonObject('{"t":"标题{带括号}","n":2}') || {}).n === 2);
const t2 = extractJsonObject('{"x":{"y":[1,2]}} 尾巴日志');
check('嵌套对象整体截取', !!t2 && t2.x.y.length === 2);
const probeFn = rpSrc.slice(rpSrc.indexOf('function probeBackend'), rpSrc.indexOf('function readBackend'));
check('接线：probeBackend 已改用 extractJsonObject（防止回退到整串 parse）',
  probeFn.includes('extractJsonObject(txt)') && !probeFn.includes('JSON.parse(txt'));

// ---------- E. 正文配图退避重试（1026 用户批准） ----------
// 判据在 platforms/toutiao.v4.js 的 uploadBodyImageWithRetry；这里用假 upload + 假 sleep，
// 不碰网络、不起浏览器——只验「瞬时拒绝会自愈、日志能自证原因、降级不外溢异常」。
(async () => {
  group('E. 正文配图上传的退避重试（瞬时拒绝自愈 + 原始返回进日志）');
  const before = total;
  const tt = require('../platforms/toutiao.v4.js')._internals;
  const { uploadBodyImageWithRetry, describeUpload, UPLOAD_BACKOFF_MS } = tt;
  const box = () => { const a = []; return [a, (...m) => a.push(m.join(' '))]; };
  const noSleep = async () => {};
  const recSleep = (arr) => async (ms) => { arr.push(ms); };
  const REJECT = { state: 'FAIL', message: '图片上传失败', url: '', original: '' };

  let calls = 0;
  let [lg, pr] = box();
  let r = await uploadBodyImageWithRetry({ upload: async () => { calls++; return { state: 'SUCCESS', url: 'u1', original: 'o1' }; }, log: pr, sleep: noSleep });
  check('E1 首次就成功 → 不多传一次', r.ok === true && r.attempts === 1 && calls === 1);
  check('E1 返回体带 url+uri（buildContentHtml 只认这两个字段）', !!r.img && r.img.url === 'u1' && r.img.uri === 'o1');
  check('E1 成功路径不打重试噪音', lg.join(' ').indexOf('重试') < 0);

  calls = 0; const slept = [];
  [lg, pr] = box();
  r = await uploadBodyImageWithRetry({
    upload: async () => { calls++; return calls === 1 ? REJECT : { state: 'SUCCESS', url: 'u2', original: 'o2' }; },
    log: pr, sleep: recSleep(slept),
  });
  check('E2 首次被拒、第二次成功 → 自愈放行', r.ok === true && r.attempts === 2 && calls === 2);
  check('E2 退避取自序列（第一次等 2000ms）', slept.length === 1 && slept[0] === UPLOAD_BACKOFF_MS[0]);
  check('E2 日志里能看到平台原文（不再只留五个字）', lg.join(' ').indexOf('图片上传失败') >= 0);

  calls = 0;
  [lg, pr] = box();
  r = await uploadBodyImageWithRetry({ upload: async () => { calls++; return REJECT; }, log: pr, sleep: noSleep });
  check('E3 默认预算下连拒三次 → 降级无图、不抛异常（1028 起默认 3 次机会）', r.ok === false && r.attempts === 3 && calls === 3);
  check('E3 降级原因含平台原文', String(r.why).indexOf('图片上传失败') >= 0);
  check('E3 降级原因含整条原始返回（可自证）', String(r.why).indexOf('原始=') >= 0 && String(r.why).indexOf('"state":"FAIL"') >= 0);

  calls = 0;
  r = await uploadBodyImageWithRetry({
    upload: async () => { calls++; return calls === 1 ? { state: 'SUCCESS', url: '', original: '' } : { state: 'SUCCESS', url: 'u3', original: 'o3' }; },
    log: () => {}, sleep: noSleep,
  });
  check('E4 state=SUCCESS 但 url 为空 → 判失败并重试（防"地址没回来"被当成功）', r.ok === true && r.attempts === 2 && calls === 2);

  calls = 0;
  r = await uploadBodyImageWithRetry({ upload: async () => { calls++; throw new Error('page closed'); }, log: () => {}, sleep: noSleep });
  check('E5 upload 抛异常 → 走重试并最终降级（异常不外溢到发布主流程）', r.ok === false && r.attempts === 3 && calls === 3 && String(r.why).indexOf('page closed') >= 0);

  const slept2 = [];
  r = await uploadBodyImageWithRetry({ upload: async () => REJECT, log: () => {}, sleep: recSleep(slept2), retries: 2 });
  check('E6 retries=2 → 退避序列 2000 再 3000', r.attempts === 3 && slept2.length === 2 && slept2[0] === 2000 && slept2[1] === 3000);

  calls = 0;
  r = await uploadBodyImageWithRetry({ upload: async () => { calls++; return REJECT; }, log: () => {}, sleep: noSleep, retries: 0 });
  check('E7 变异例：retries=0 → 只传一次（把"重试"摘掉这条就红）', r.ok === false && r.attempts === 1 && calls === 1);

  r = await uploadBodyImageWithRetry({ log: () => {}, sleep: noSleep });
  check('E8 缺 upload 回调 → 不抛、直接判不可用', r.ok === false && r.attempts === 0);
  check('E9 退避序列正本＝[2000,3000]（用户口径"等 2~3 秒"）', Array.isArray(UPLOAD_BACKOFF_MS) && UPLOAD_BACKOFF_MS.join(',') === '2000,3000');
  check('E10 describeUpload 对空响应也有输出（不会打 undefined）', describeUpload(null).indexOf('无响应') >= 0);

  const ttSrc = fs.readFileSync(path.join(WS, 'publish-pipeline', 'platforms', 'toutiao.v4.js'), 'utf8');
  check('E11 接线：发布循环真的调了重试包装', ttSrc.includes("uploadBodyImageWithRetry({ upload: () => cdp.evaluate(SCRIPT_UPLOAD_BODY_IMG), log })"));
  check('E12 接线：旧的"一次失败就静默降级"写法已不在循环里', !ttSrc.includes('imgs[i] = { url: up.url, uri: up.original };'));
  check('E13 接线：helper 已导出给回归测试用', /_internals\s*=\s*\{[^}]*uploadBodyImageWithRetry/.test(ttSrc));
  // E14/E15（1028 加固）：1028 06:43 那张漏掉的图，形状＝前两次被拒、第三次会成——
  // 旧默认（1 次重试）在第 2 次就放弃，所以这两条断言就是「那次不再漏图」的证明。
  calls = 0;
  r = await uploadBodyImageWithRetry({
    upload: async () => { calls++; return calls <= 2 ? REJECT : { state: 'SUCCESS', url: 'u4', original: 'o4' }; },
    log: () => {}, sleep: noSleep,
  });
  check('E14 前两次被拒、第三次成功 → 默认预算能救回（1028 漏图那一张的形状）', r.ok === true && r.attempts === 3 && calls === 3);
  check('E15 默认预算正本＝retries 2（把默认改回 1 这条就红）', /\?\s*opts\.retries\s*:\s*2/.test(ttSrc));

  check('E 组断言数下限（防整组被静默删空）', total - before >= 17, '实际 ' + (total - before));

  // ---------- F. 作品声明（1109 接线） ----------
  // 依据＝发文页前端 bundle：source_info 钩子只在 PUBLISH 分支把 info_source 并进 extra；
  //   枚举 AI=3。这里锁住「正式发布带、草稿不带、原字段不被覆盖」三件事。
  group('F. 作品声明 extra.info_source（正式发布自动勾「引用AI」）');
  const beforeF = total;
  const { buildExtra, AI_SOURCE_TYPE } = require(path.join(WS, 'publish-pipeline', 'platforms', 'toutiao.v4.js'))._internals;
  const ePub = buildExtra(false, 1200);
  check('F1 正式发布 extra.info_source.source_type = 3（引用AI）', !!(ePub.info_source && ePub.info_source.source_type === 3 && AI_SOURCE_TYPE === 3));
  check('F2 草稿不带 info_source（发文页草稿 save=0 同样不落声明）', !('info_source' in buildExtra(true, 1200)));
  check('F3 原有 extra 字段不被覆盖', ePub.content_source === 100000000402 && ePub.tuwen_wtt_transfer_switch === '1' && ePub.content_word_cnt === 1200);
  check('F4 接线：payload 用 buildExtra 组装、发布后回读作品声明', ttSrc.includes('const extra = buildExtra(draft, plainLength(content));') && ttSrc.includes('作品声明回读'));
  check('F 组断言数下限', total - beforeF >= 4, '实际 ' + (total - beforeF));
})().then(() => {
  console.log('\n自测：' + pass + '/' + total + ' 通过');
  process.exit(pass === total ? 0 : 1);
}, (e) => {
  console.log('  FAIL E 组自身异常 —— ' + ((e && e.stack) || e));
  console.log('\n自测：' + pass + '/' + total + ' 通过');
  process.exit(1);
});
