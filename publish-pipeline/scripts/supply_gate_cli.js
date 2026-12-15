#!/usr/bin/env node
// supply_gate_cli.js -- 把供给侧门禁接到「非 Node 起班器」（PS wrapper、bat、别的语言）的桥。
//
// 为什么需要：判据在 lib/supply-gate.js，但示例企业D/其他班的起班器是 PowerShell、直接拼一条
// 单行 prompt 传给执行器。PowerShell 5.1 读子进程 stdout 会按控制台代码页解码中文（GBK），
// 门禁行经 stdout 回传会变成「??????」。所以本桥**不靠 stdout 传中文**：它自己把门禁行
// 追加进 prompt 副本（UTF-8），只在 stdout 打一行 ASCII 摘要，wrapper 拿返回的文件当模板。
//
// 用法：
//   node supply_gate_cli.js --target <目标.json> --prompt <模板.txt> [--out <副本.txt>]
//        [--pool <索引.json>] [--index-script <sq-pool-index.js>] [--index-args "--days-back 120"]
//        [--enterprise <名字>] [--force-new]
// 目标 JSON 可带 enterprise / forceNewWrite / poolIndex / indexEnterprise（见 lib/supply-gate.js）；
// 1202 起推荐每家企业用独立 poolIndex，`--pool` 只在临时覆盖时给。
// 退出码：0=完成（含「池读不到、不注门禁」的降级）；2=参数缺失。绝不因门禁判负而阻断起班。
'use strict';
const fs = require('fs');
const path = require('path');
const { decide } = require('../lib/supply-gate');

const ROOT = path.resolve(__dirname, '..', '..');
function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const has = (n) => process.argv.includes(n);

const targetJson = arg('--target', '');
const promptPath = arg('--prompt', '');
const lineOut = arg('--line-out', '');
if (!targetJson || (!promptPath && !lineOut)) {
  console.log('GATE error=missing-args (need --target and --prompt/--line-out)');
  process.exit(2);
}
const poolPath = arg('--pool', '') || undefined;   // 不给＝用目标 JSON 的 poolIndex；再缺才回落默认聚合池
const indexScript = arg('--index-script', path.join(ROOT, 'publish-pipeline', 'scripts', 'sq-pool-index.js'));
const outPath = arg('--out', '');
const indexArgs = arg('--index-args', '').split(/\s+/).filter(Boolean);

const g = decide({
  poolIndexPath: poolPath,
  indexScriptPath: indexScript,
  indexArgs,
  targetJsonPath: targetJson,
  enterprise: arg('--enterprise', '') || undefined,
  forceNewWrite: has('--force-new') ? true : undefined,
});

if (!g.line) {
  if (lineOut) { try { fs.writeFileSync(lineOut, '', 'utf8'); } catch (_) {} }
  console.log('GATE mode=unknown usable=- target=- out=-');
  process.exit(0);
}
if (lineOut) {
  try { fs.writeFileSync(lineOut, g.line + '\n', 'utf8'); } catch (e) { console.log('GATE error=line-out-' + String(e.message).slice(0, 60)); }
}
if (!promptPath) {
  console.log('GATE mode=' + g.mode + ' usable=' + g.usable + ' target=' + g.target + ' line-out=' + lineOut);
  process.exit(0);
}
try {
  const tpl = fs.readFileSync(promptPath, 'utf8');
  const eff = outPath || path.join(path.dirname(promptPath), path.basename(promptPath).replace(/\.txt$/i, '') + '.effective.txt');
  fs.writeFileSync(eff, tpl.replace(/\s*$/, '') + '\n' + g.line + '\n', 'utf8');
  console.log('GATE mode=' + g.mode + ' usable=' + g.usable + ' target=' + g.target + ' out=' + eff);
} catch (e) {
  console.log('GATE error=' + String(e.message).replace(/\s+/g, '-').slice(0, 120));
}
process.exit(0);
