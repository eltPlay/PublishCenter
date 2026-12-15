#!/usr/bin/env node
// run-shunqi-account.js —— 示例企业A顺企「单账号一条龙」：门禁 → 成批 → 发布，全部用 ASCII 参数驱动。
//
// 为什么要有它：示例企业A机的 shell 通道（cmd/PowerShell + GBK 代码页）会把命令行里的中文糊成乱码，
// 实测 `Get-ChildItem 产物库\文档` 直接 PathNotFound、`--scope 示例企业A` 变成 `--scope 浜戞瘏缃戠粶`。
// 而 Node 的 spawn 走 UTF-16 参数，不经 shell ⇒ 中文在脚本内部传参是安全的。
// 所以：命令行只允许 ASCII（a1..a4 / net），中文全部在脚本里映射。
//
// 用法：
//   node publish-pipeline/scripts/run-shunqi-account.js --ent a1 --date 20261031 [--mode publish|draft|--draft-only] [--skip-draft-spec]
//   注意：--draft-only 与 --mode draft 同义（1116 修）。任务书/worker 注释一直写 --draft-only，
//   旧版只认 --mode draft ⇒ 该参数被静默忽略、直接跑正式发布，违反「agent 只成批、发布交 worker」。
//
// 行为：
//   1) fix_img_positions.py --check <date>          （整日扫，只报结果）
//   2) check_draft_spec.py <date> --files <账号>    （该账号的稿）
//   3) md2batch.py <date> --files <账号> --out example_a-<MMDD>-<账号>-sq.json
//   4) index.js --publish|--draft publish-pipeline/input/<批次>.json
// 输出只打 ASCII 摘要，避免 GBK 控制台把中文糊掉看不清结论。
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { childExitCode } = require('../lib/batch-exit');

const ROOT = path.resolve(__dirname, '..', '..');
const PY = path.join(ROOT, 'runtime', 'python', 'python.exe');
const NODE = path.join(ROOT, 'runtime', 'node', 'node.exe');
const ENT = { net: '示例企业A', a1: '示例企业A1', a2: '示例企业A2', a3: '示例企业A3', a4: '示例企业A4' };

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : def;
}
const code = String(arg('ent', '')).toLowerCase();
const date = String(arg('date', ''));
// 1116 修：任务书（cron/example_a-shunqi-matrix*.txt）与 sq-publish-worker.js 的注释一直写 `--draft-only`，
// 而本脚本旧版只认 `--mode draft` ⇒ `--draft-only` 被静默忽略、脚本照常跑**正式发布**（1103 定的是
// 「agent 只写稿+成批，发布交 sq-publish-worker」）。1116 08:07 实测：08:05 看门狗按任务书原样跑
// `--draft-only`，结果起了一路 index.js --publish，因输出过大 ENOBUFS 被 SIGTERM。
// 现在两种写法同义，且 --draft-only 优先于 --mode（安全侧：拿不到意外的正式发布）。
const draftOnly = process.argv.includes('--draft-only');
const mode = draftOnly || String(arg('mode', 'publish')) === 'draft' ? 'draft' : 'publish';
const skipSpec = process.argv.includes('--skip-draft-spec');
const ent = ENT[code];

if (!ent || !/^\d{8}$/.test(date)) {
  console.log('USAGE: node run-shunqi-account.js --ent <net|a1|a2|a3|a4> --date YYYYMMDD [--mode publish|draft]');
  process.exit(2);
}

// 1102 I4：暂停账号在**入口**就挡死，不靠任务书里那句「跳过示例企业A2」。
// 为什么：这条工具是逐账号起的，模型只要漏读一节就会给技术测试号发稿，而且不会有任何报错。
// 开关的唯一读法＝lib/shunqi-target（与 preflight 的 accounts= 同一份实现）。
const shunqiTarget = require('../lib/shunqi-target');
const pause = shunqiTarget.isPaused(ROOT, ent);
if (pause.error) console.log('WARN: 读不到当日目标表，暂停开关无法校验（' + pause.error + '）');
if (pause.paused) {
  console.log('PAUSED: ' + code + ' (' + ent + ') 在目标表里 paused=true —— ' + (pause.reason || '账号已暂停发布'));
  console.log('  恢复＝把 publish-pipeline/cron/example_a-shunqi-daily-target.json 里该账号的 paused 改 false（并恢复 product/news）');
  process.exit(2);
}
const mmdd = date.slice(4);
const batchName = `example_a-${mmdd}-${ent}-sq.json`;
const log = (s) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${s}`);

function run(label, exe, args, opts) {
  const env = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
  const r = spawnSync(exe, args, { cwd: ROOT, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, timeout: (opts && opts.timeout) || 1800000 });
  const out = (r.stdout || '') + (r.stderr || '');
  const tail = out.trim().split(/\r?\n/).slice(-4).join(' | ');
  log(`${label}: exit=${r.status}${r.signal ? ' sig=' + r.signal : ''}${tail ? ' :: ' + tail.slice(0, 300) : ''}`);
  return { status: r.status, signal: r.signal, error: r.error, out };
}

// 1) 占位符/位置门禁（整日）
run('positions', PY, [path.join(ROOT, 'publish-pipeline', 'scripts', 'fix_img_positions.py'), '--check', date], { timeout: 600000 });

// 2) 内容门禁（该账号）
let specOk = true;
if (!skipSpec) {
  const r = run('draft-spec', PY, [path.join(ROOT, '工具脚本', 'check_draft_spec.py'), date, '--files', ent], { timeout: 600000 });
  // 只看退出码：脚本输出经 GBK 控制台会变乱码，按文字匹配会误判（1031 实测误报 SPEC_GATE_FAILED）
  specOk = r.status === 0;
  if (!specOk) {
    log('SPEC_GATE_FAILED —— 先修稿，不要发布');
    process.exit(1);
  }
}

// 3) 成批
const r3 = run('md2batch', PY, [
  path.join(ROOT, 'publish-pipeline', 'scripts', 'md2batch.py'), date,
  '--ent', ent, '--out', batchName
], { timeout: 900000 });
if (r3.status !== 0) { log('BATCH_FAILED'); process.exit(1); }

// 3.5) 顺企「账号↔类目/参数模板」门（1111 新增）
// 根因＝1110 那 8 篇「顺企网发布被拒: 分类选择错误」：改写存量池时沿用原稿 frontmatter，示例企业A1／示例企业A3
// 带着示例企业A4 的类目「软件开发/APP开发」提交，账号没这类目 ⇒ 后台必拒，worker 还按可重试错误一路 retry 到 23。
// 判据＝选定表 cron/shunqi-account-templates.json（脚本启动即断言它与 shunqi-templates/<账号>.json 一致）。
// 这里只纠批次 JSON（发布读它）；纠不动的（该账号压根没这类目）判负，不交 worker。
const rCat = run('shunqi-cat-gate', NODE, [
  path.join(ROOT, 'publish-pipeline', 'scripts', 'shunqi_cat_gate.js'), '--batch', batchName, '--apply'
], { timeout: 120000 });
if (rCat.status !== 0) { log('CAT_GATE_FAILED ent=' + code + ' exit=' + rCat.status + ' —— 类目/模板纠不动，人工定后再发'); process.exit(1); }

// 3.7) 批次内容质量门（1123 定，机器门在 worker 之前）：
//   · 配图：主图同批唯一、正文图每张 ≤2（check_shunqi_batch_images.js 默认口径）
//   · 人称：我们/你各 ≥5；特别说明不得出现「存量内容改写」等内部口径句（check_shunqi_we_ni.js）
//   · 同质化（1124 加）：图注变体 ≥3、同产品词 ≤12（check_shunqi_batch_diversity.js）
// 成批后先跑一次图注轮换（1124 加：平台「重复度」会把 210 篇里同一句图注算成同质化），
// 不过就把批次移出扫描面（临时文件/rejected-batches），绝不让 worker 捡走带病批次。
const batchPath0 = path.join(ROOT, 'publish-pipeline', 'input', batchName);
if (fs.existsSync(batchPath0)) {
  const rImg = run('img-dup-gate', NODE, [
    path.join(ROOT, 'publish-pipeline', 'scripts', 'check_shunqi_batch_images.js'), '--file', batchPath0
  ], { timeout: 120000 });
  const rWe = run('we-ni-gate', NODE, [
    path.join(ROOT, 'publish-pipeline', 'scripts', 'check_shunqi_we_ni.js'), '--file', batchPath0
  ], { timeout: 120000 });
  // 1124：图注轮换（确定性，按 id 选变体；md 存档同步），必须在同质化门前跑
  run('caption-rotate', NODE, [
    path.join(ROOT, 'publish-pipeline', 'scripts', 'sq_caption_rotate.js'), '--file', batchPath0, '--apply'
  ], { timeout: 120000 });
  const rDiv = run('diversity-gate', NODE, [
    path.join(ROOT, 'publish-pipeline', 'scripts', 'check_shunqi_batch_diversity.js'), '--file', batchPath0
  ], { timeout: 120000 });
  if (rImg.status !== 0 || rWe.status !== 0 || rDiv.status !== 0) {
    const rejectDir = path.join(ROOT, '临时文件', 'rejected-batches');
    fs.mkdirSync(rejectDir, { recursive: true });
    const dest = path.join(rejectDir, batchName.replace(/\.json$/, '') + '.rejected-' + Date.now() + '.json');
    try { fs.renameSync(batchPath0, dest); } catch (_) {}
    log(`QUALITY_GATE_FAILED ent=${code} img=${rImg.status} weni=${rWe.status} div=${rDiv.status} —— 批次已移出扫描面（${path.basename(dest)}），改图/改稿后重跑`);
    process.exit(1);
  }
}

// 3.6) --draft-only：任务书定义是「只到门禁+md2batch，秒回，发布交 worker」。
// 1116 前这里会继续调 index.js（--draft 也会开浏览器、写平台草稿），大批次还会撞 spawnSync
// 默认 1MB 缓冲（ENOBUFS ⇒ 子进程被 SIGTERM），任务书写的「秒回」根本不成立。现在直接收口。
if (draftOnly) {
  log(`DONE ent=${code} mode=draft-only batch=${batchName} —— 门禁+成批完成，发布交 sq-publish-worker`);
  process.exit(0);
}

// 4) 发布
const batchPath = path.join(ROOT, 'publish-pipeline', 'input', batchName);
if (!fs.existsSync(batchPath)) { log('BATCH_MISSING ' + batchName); process.exit(1); }
// 1102 P0：md2batch 红线拦截时不写 JSON，但旧版退出码仍是 0 ⇒ 这里会拿「上一轮残留的旧批次」去发布，
// 1 秒内全部命中「跳过已完成」，报 exit=0 却一篇没发（1102 20:08 实测 a1 2 处、a4 5 处红线各踩一次）。
// 判据：批次文件必须是本次 md2batch 刚写的（60 秒内），否则拒绝发布。md2batch 侧也已改为红线时 exit=1。
const batchAgeMs = Date.now() - fs.statSync(batchPath).mtimeMs;
if (batchAgeMs > 60000) {
  log(`BATCH_STALE ${batchName} age=${Math.round(batchAgeMs / 1000)}s —— 门禁没产出新批次（大概率红线拦截），改稿后重跑`);
  process.exit(1);
}
const flag = mode === 'draft' ? '--draft' : '--publish';
const r4 = run('publish', NODE, [path.join(ROOT, 'publish-pipeline', 'index.js'), flag, batchPath], { timeout: 7200000 });
// 1102 P0：spawnSync 超时 / exe 不存在时 status=null，旧写法 `r4.status || 0` 会把它当成功。
// 这会让 04:30 的 agent 以为整个账号发完了，剩余篇目与失败全部消失。判定收在 lib/batch-exit.js。
const rc = childExitCode(r4);
log(`DONE ent=${code} mode=${mode} exit=${r4.status} err=${r4.error ? (r4.error.code || r4.error.message) : '-'}`);
process.exit(rc);
