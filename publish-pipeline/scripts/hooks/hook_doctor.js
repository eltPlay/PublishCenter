#!/usr/bin/env node
// hook_doctor.js —— 判断「规则完整性钩子到底有没有在跑」（钩子最怕"挂上了却没生效"，靠人猜没用）
//
// ⚠ 0924：宿主 ZCode 已卸载 ⇒ **本机跑本脚本必然在「1. 配置文件」报 NG、退出码 1**，这是预期结果，
//   不是故障。本脚本与 rule_guard.js 一起留着待复用（挂到新宿主时用它验"是否真注册上了"）。
//   当下规则文件的完整性靠 `check_rule_integrity.js` + `selfcheck`「1h」，改完手工跑。
//

// 依据（全部来自 bundle 实测，不是文档推测）：
//   · 工作区配置文件名候选 = <dir>/zcode.json 与 <dir>/.zcode/config.json（bundle 的 L_r()）
//   · configuration hooks 必须 hooks.enabled:true，否则整个 runner 不注册
//   · 钩子执行记录会写进 ~/.zcode/cli/log/zcode-<日期>.jsonl
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\hooks\hook_doctor.js
//   退出码 0 = 配置就绪（且本机日志里见过钩子执行记录）；1 = 有需要处理的地方
//   ⚠ 配置是**会话启动时读取**的：新建/改动配置后，要**新开一个会话**才会生效——
//     本脚本会据此区分「配置没写对」与「配置写对了但本会话启动更早」。

const fs = require('fs');
const path = require('path');
const os = require('os');

const WS = path.resolve(__dirname, '..', '..', '..');
const LOG_DIR = path.join(os.homedir(), '.zcode', 'cli', 'log');
const CONFIG = path.join(WS, '.zcode', 'config.json');
const ALT_CONFIG = path.join(WS, 'zcode.json');

let problems = 0;
const ok = (s) => console.log('  [OK]   ' + s);
const bad = (s) => { problems++; console.log('  [NG]   ' + s); };
const info = (s) => console.log('  [INFO] ' + s);

console.log('== 1. 配置文件 ==');
const cfgPath = fs.existsSync(CONFIG) ? CONFIG : (fs.existsSync(ALT_CONFIG) ? ALT_CONFIG : null);
if (!cfgPath) bad('既没有 .zcode/config.json 也没有 zcode.json（bundle 只认这两个文件名）');
else {
  ok('找到配置：' + path.relative(WS, cfgPath));
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); ok('JSON 合法'); }
  catch (e) { bad('JSON 解析失败：' + e.message + '（整份配置会被丢弃）'); }
  if (cfg) {
    if (cfg.hooks && cfg.hooks.enabled === true) ok('hooks.enabled = true（这是能否注册 runner 的开关）');
    else bad('hooks.enabled 不是 true —— configuration hooks 默认关闭，钩子不会跑');
    const events = (cfg.hooks && cfg.hooks.events) || {};
    const names = Object.keys(events);
    if (!names.length) bad('hooks.events 为空');
    else info('已声明事件：' + names.join(', '));
    for (const n of names) {
      if (!['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'Stop'].includes(n)) {
        bad(`事件名「${n}」不在 ZCode 支持的七个事件里（不支持的名称永远不会触发）`);
      }
    }
    // 逐条检查声明：字段类型 + 可执行文件/脚本是否存在
    for (const [ev, arr] of Object.entries(events)) {
      (arr || []).forEach((decl, i) => {
        if (!decl || typeof decl !== 'object') return bad(`${ev}[${i}] 不是对象`);
        if (decl.matcher !== undefined && typeof decl.matcher !== 'string') bad(`${ev}[${i}].matcher 必须是字符串（正则）`);
        (decl.hooks || []).forEach((h, j) => {
          const tag = `${ev}[${i}].hooks[${j}]`;
          if (h.type !== 'process' && h.type !== 'command') return bad(`${tag}.type 必须是 process 或 command`);
          if (h.type === 'process') {
            if (!Array.isArray(h.args)) bad(`${tag}.args 必须是数组（process 型）`);
            if (h.shell !== undefined || h.timeout !== undefined) bad(`${tag} 混用了 command 型的字段（shell/timeout），会被丢弃`);
          }
          const exe = String(h.command).replace(/^"|"$/g, '');
          if (!fs.existsSync(exe)) bad(`${tag}.command 指向的文件不存在：${exe}`);
          else ok(`${tag} 可执行文件存在（${path.basename(exe)}）`);
          for (const a of h.args || []) {
            if (/\.(js|mjs|cjs)$/.test(a) && !fs.existsSync(a)) bad(`${tag}.args 里的脚本不存在：${a}`);
          }
        });
      });
    }
  }
}

console.log('\n== 2. 钩子脚本自检（用合成输入跑一遍，不看配置也要能工作） ==');
const guard = path.join(WS, 'publish-pipeline', 'scripts', 'hooks', 'rule_guard.js');
if (!fs.existsSync(guard)) bad('守卫脚本不存在：' + guard);
else {
  const { spawnSync } = require('child_process');
  const nodeExe = path.join(WS, 'runtime', 'node', 'node.exe');
  // 锚点要从文件里**实地取**（写成硬编码就等着哪天锚点变了、自检永远绿）
  const agentsFile = path.join(WS, 'AGENTS.md');
  const anchorLine = fs.readFileSync(agentsFile, 'utf8').split('\n').find((l) => l.startsWith('- **三处记忆各管一段'));
  if (!anchorLine) {
    bad('AGENTS.md 里找不到测试锚点「- **三处记忆各管一段…」——规则可能被改过，请更新本脚本的探针');
  } else {
    const r = spawnSync(nodeExe, [guard, '--mode', 'pre'], {
      input: JSON.stringify({ tool_name: 'Edit', cwd: WS, tool_input: { file_path: agentsFile, old_string: anchorLine.slice(0, 12), new_string: '- 破坏性测试（只取片段锚点，应被拦）\n' } }),
      encoding: 'utf8',
    });
    let j = null;
    try { j = JSON.parse((r.stdout || '').trim() || 'null'); } catch { /* ignore */ }
    if (r.status !== 0) bad('守卫脚本退出码异常：' + r.status);
    else if (j && j.permissionDecision === 'deny') ok('守卫脚本工作正常（对破坏性编辑给出 deny）');
    else bad('守卫脚本没有拦下破坏性编辑，输出：' + JSON.stringify(r.stdout));
  }
}

console.log('\n== 3. 本机日志里有没有钩子执行记录 ==');
if (!fs.existsSync(LOG_DIR)) info('日志目录不存在（' + LOG_DIR + '），说明本机还没跑过钩子');
else {
  const files = fs.readdirSync(LOG_DIR).filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({ f, p: path.join(LOG_DIR, f), m: fs.statSync(path.join(LOG_DIR, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  const hit = [];
  // 只扫最近两个日志文件，避免大文件拖时间
  for (const x of files.slice(0, 2)) {
    const lines = fs.readFileSync(x.p, 'utf8').split('\n');
    for (const l of lines) {
      if (/"module":"hooks?"|hook\.run|hooks\.run|workspace-hook|hookExecution|hook_execution|"hookId"/i.test(l)) hit.push({ f: x.f, l });
    }
  }
  if (hit.length) {
    ok(`最近日志里有 ${hit.length} 条钩子记录（举例）`);
    hit.slice(-3).forEach((h) => info(h.f + ' :: ' + h.l.slice(0, 200)));
  } else {
    info('最近两个日志文件里没有钩子执行记录');
    info('→ 若配置检查全部通过，通常就是「配置是在本会话启动之后才写的」：');
    info('   钩子配置在会话启动时读取，**新开一个会话**即生效。验证办法：新会话里随便改一处 AGENTS.md 的规则行，');
    info('   看是否出现「规则文件完整性预检」的拦截（有意测破坏性编辑时，先建 临时文件/rule_guard_off 再删）。');
    info('   兜底（不依赖钩子）：改完规则文件手动跑 runtime\\node\\node.exe publish-pipeline\\scripts\\check_rule_integrity.js');
  }
}

console.log('\n== 4. 例外开关 ==');
const off = path.join(WS, '临时文件', 'rule_guard_off');
info(off + (fs.existsSync(off) ? ' 存在 → 钩子当前**被豁免**（有意删规则时用，用完删掉）' : ' 不存在 → 钩子处于拦截状态（正常）'));

console.log(`\n结果：${problems ? '❌ ' + problems + ' 处待处理' : '✅ 配置就绪'}`);
process.exit(problems ? 1 : 0);
