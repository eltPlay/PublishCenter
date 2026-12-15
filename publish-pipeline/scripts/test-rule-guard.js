// test-rule-guard.js —— rule_guard.js（ZCode 钩子）的正反双向测试
// 钩子最容易"看着挂上了其实没生效"，所以这里用合成 stdin 把每条判据都钉一遍，
// 其中「post 模式能发现真实文件被破坏」那条会**临时污染 AGENTS.md 再精确还原**（带哈希校验）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

// 0922 M0：原来写死工作空间根 —— 副本里会把改写动作做到**老空间**的 AGENTS.md 上
//   （本测试会临时污染 AGENTS.md 再按哈希精确还原，指错对象就是真破坏）。改由根解析器反推。
const WS = require('../lib/wsroot').WS_ROOT;
const NODE = path.join(WS, 'runtime', 'node', 'node.exe');
const GUARD = path.join(WS, 'publish-pipeline', 'scripts', 'hooks', 'rule_guard.js');
const AGENTS = path.join(WS, 'AGENTS.md');

let pass = 0, total = 0;
function run(mode, payload) {
  const r = spawnSync(NODE, [GUARD, '--mode', mode], { input: JSON.stringify(payload), encoding: 'utf8', cwd: WS });
  let json = null;
  try { json = JSON.parse((r.stdout || '').trim() || 'null'); } catch { /* 非 JSON 输出 */ }
  return { code: r.status, json, raw: r.stdout || '' };
}
function check(name, cond, detail) {
  total++;
  if (cond) { pass++; console.log('✅ ' + name); } else console.log('❌ ' + name + (detail ? '  → ' + detail : ''));
}
const agentsText = fs.readFileSync(AGENTS, 'utf8');
// 锚点行**从文件里现取**，别在这儿抄一份字面量：0924 那轮把这条规则的措辞加了粗体，
// 抄死的锚点当场匹配不上 → rule_guard 拿不到锚点就"模拟不出结果"、静默放行，
// 用例③于是报「吃掉整条规则没被拦」——**假红**（真判据没问题，是测试自己腐烂）。
// 取 REQUIRED.agents 里那句标记所在的整行（标记本身由 check_rule_integrity 保证必须在 AGENTS.md 里）。
const ANCHOR_MARK = require('./rule-checks.js').REQUIRED.agents
  .find((m) => m.includes('未验证的猜测要标'));
const anchorLine = agentsText.split('\n').find((l) => l.includes(ANCHOR_MARK));
if (!anchorLine) {
  console.log('❌ AGENTS.md 里找不到含标记「' + ANCHOR_MARK + '」的那一行——本测试的锚点无从取，'
    + '先跑 check_rule_integrity.js 看必备规则是不是真丢了（不许静默跳过后当成通过）');
  process.exit(1);
}
const editPayload = (oldS, newS) => ({ tool_name: 'Edit', cwd: WS, tool_input: { file_path: AGENTS, old_string: oldS, new_string: newS } });

// ① pre + 正确插法（整行锚点 + 原行原样回写）→ 必须放行
let r = run('pre', editPayload(anchorLine, anchorLine + '\n- 临时测试新增的一条规则。'));
check('pre：正确插法放行（无输出、退出码 0）', r.code === 0 && !r.json, JSON.stringify(r));

// ② pre + 片段锚点（原行剩余部分被拼到新内容后面）→ 必须 deny
r = run('pre', editPayload(anchorLine.slice(0, 20), '- 新条目\n'));
check('pre：片段锚点（会留畸形行）被拦下',
  r.code === 0 && r.json && r.json.permissionDecision === 'deny' && /畸形行/.test(r.json.permissionDecisionReason || ''),
  JSON.stringify(r));

// ③ pre + 整行锚点但没回写原行（整条规则消失）→ 必须 deny
r = run('pre', editPayload(anchorLine + '\n', '- 一条全新的规则。\n'));
check('pre：吃掉整条规则被拦下',
  r.code === 0 && r.json && r.json.permissionDecision === 'deny' && /必备规则消失/.test(r.json.permissionDecisionReason || ''),
  JSON.stringify(r));

// ④ pre + 不在受检范围（随手写文章 md）→ 必须放行（别拖慢日常写作）
r = run('pre', { tool_name: 'Write', cwd: WS, tool_input: { file_path: path.join(WS, '产物库/文档/示例企业A-测试-20260915.md'), content: '：这行畸形但不在受检范围' } });
check('pre：非受检文件放行', r.code === 0 && !r.json, JSON.stringify(r));

// ⑤ pre + Write 整篇内容里带畸形行（针对规范册：只查畸形行，无规则清单）→ 必须 deny
r = run('pre', { tool_name: 'Write', cwd: WS, tool_input: { file_path: path.join(WS, '规范/各平台写法规范.md'), content: '# 标题\n：畸形行\n' } });
check('pre：Write 覆盖出畸形行被拦下',
  r.code === 0 && r.json && r.json.permissionDecision === 'deny', JSON.stringify(r));

// ⑥ post + 真实文件完好 → 静默放行
r = run('post', { tool_name: 'Edit', cwd: WS, tool_input: { file_path: AGENTS } });
check('post：文件完好时静默放行', r.code === 0 && !r.json, JSON.stringify(r));

// ⑦ post + 真实文件被破坏（临时污染 → 复检 → 精确还原）
const beforeHash = crypto.createHash('sha256').update(agentsText).digest('hex');
let restored = false;
try {
  fs.writeFileSync(AGENTS, agentsText + '\n：这是一条临时注入的畸形行\n', 'utf8');
  r = run('post', { tool_name: 'Edit', cwd: WS, tool_input: { file_path: AGENTS } });
  check('post：发现真实文件畸形行并注入上下文',
    r.code === 0 && r.json && r.json.hookEventName === 'PostToolUse' && /畸形行/.test(r.json.additionalContext || ''),
    JSON.stringify(r));
} finally {
  fs.writeFileSync(AGENTS, agentsText, 'utf8');
  const afterHash = crypto.createHash('sha256').update(fs.readFileSync(AGENTS, 'utf8')).digest('hex');
  restored = afterHash === beforeHash;
}
check('post：污染测试后文件已精确还原（sha256 一致）', restored);

// ⑧ 旁路复检：Bash 改文件（没有 file_path 可看）→ 整体复检，发现破坏要报
try {
  fs.writeFileSync(AGENTS, agentsText + '\n：Bash 旁路污染测试行\n', 'utf8');
  r = run('post', { tool_name: 'Bash', cwd: WS, tool_input: { command: 'sed -i ...' } });
  check('post：Bash 旁路复检能发现破坏',
    r.code === 0 && r.json && r.json.hookEventName === 'PostToolUse' && /旁路复检/.test(r.json.additionalContext || ''),
    JSON.stringify(r));
} finally {
  fs.writeFileSync(AGENTS, agentsText, 'utf8');
}
check('post：旁路测试后文件已精确还原', crypto.createHash('sha256').update(fs.readFileSync(AGENTS, 'utf8')).digest('hex') === beforeHash);

// ⑨ 豁免开关：临时文件/rule_guard_off 存在时全放行
const offFlag = path.join(WS, '临时文件', 'rule_guard_off');
try {
  fs.writeFileSync(offFlag, '', 'utf8');
  r = run('pre', editPayload(anchorLine.slice(0, 20), '- 新条目\n'));
  check('pre：豁免开关生效（有意改规则时可放行）', r.code === 0 && !r.json, JSON.stringify(r));
} finally {
  try { fs.unlinkSync(offFlag); } catch {}
}
r = run('pre', editPayload(anchorLine.slice(0, 20), '- 新条目\n'));
check('pre：删掉豁免开关后立即恢复拦截', r.code === 0 && r.json && r.json.permissionDecision === 'deny', JSON.stringify(r));

// ───────────────────────────────────────────────────────────────────────────
// 指令文件体积预算（0916 新增；0924 改线 100 KB→30 KB）：AGENTS.md 每次会话全量装载，
// 撑过预算＝所有会话一起付位置成本，所以要么拦住、要么至少要提醒。三条判据正反都钉一遍。
// ⚠ 阈值取 rule-checks.js 的唯一实现，**不许在这里另写数字**（旧写法另写了 102400/94208，
//   与 rule-checks 的 88 KB 提醒线已经漂开过一次）。
// ⚠ ⑪「只过提醒线不拦」这例要求 AGENTS.md 当前**低于**提醒线，否则 padToSoft 会把样本撑过上限；
//   所以跑本测试的时机是「AGENTS.md 已瘦进预算」之后（现值见 selfcheck 1g 打印）。
// ───────────────────────────────────────────────────────────────────────────
const sizeNow = Buffer.byteLength(agentsText, 'utf8');
const LIMIT = require(path.join(__dirname, 'rule-checks.js')).HARD_BYTES;
const SOFT = require(path.join(__dirname, 'rule-checks.js')).SOFT_BYTES;
const padToHard = Math.max(3000, LIMIT - sizeNow + 3000);   // 必定超硬上限
const padToSoft = Math.max(1200, SOFT - sizeNow + 900);      // 过提醒线、但不超硬上限

// ⑩ pre + 这次改动会让 AGENTS.md 超过体积上限 → 必须 deny（否则预算白定，越写越大）
r = run('pre', { tool_name: 'Write', cwd: WS, tool_input: { file_path: AGENTS, content: agentsText + '\n' + 'x'.repeat(padToHard) + '\n' } });
check('pre：撑过体积上限被拦下',
  r.code === 0 && r.json && r.json.permissionDecision === 'deny' && /预算/.test(r.json.permissionDecisionReason || ''),
  JSON.stringify(r).slice(0, 300));

// ⑪ pre + 只过提醒线、没超上限 → **不许拦**（别天天误拦正常编辑）
r = run('pre', { tool_name: 'Write', cwd: WS, tool_input: { file_path: AGENTS, content: agentsText + '\n' + 'x'.repeat(padToSoft) + '\n' } });
check('pre：只过提醒线时不拦（避免误伤日常编辑）',
  r.code === 0 && !(r.json && r.json.permissionDecision === 'deny'),
  JSON.stringify(r).slice(0, 300));

// ⑫ 规范/ 各册不受加载预算限制（它们不进上下文）→ 大幅膨胀也必须放行
r = run('pre', { tool_name: 'Write', cwd: WS, tool_input: { file_path: path.join(WS, '规范/发布管线运维.md'), content: '# 标题\n' + 'y'.repeat(LIMIT * 2) + '\n' } });
check('pre：规范/ 册子不受预算限制（放行）', r.code === 0 && !r.json, JSON.stringify(r).slice(0, 200));

// ⑬ post + 真实文件过提醒线 → 要注入提醒（临时胀大再精确还原，带 hash 校验）
try {
  fs.writeFileSync(AGENTS, agentsText + '\n' + 'x'.repeat(padToSoft) + '\n', 'utf8');
  r = run('post', { tool_name: 'Edit', cwd: WS, tool_input: { file_path: AGENTS } });
  check('post：过提醒线时注入整理提醒',
    // 0924：文案随「100 KB 静默截断」改线成「30 KB 体积预算」，旧断言的字面量「加载预算」已不存在
    //（判据取 rule-checks.js 的 budgetAdvice，措辞会变——这里只认"提到预算"这一事实）
    r.code === 0 && r.json && r.json.hookEventName === 'PostToolUse' && /预算/.test(r.json.additionalContext || ''),
    JSON.stringify(r).slice(0, 300));
} finally {
  fs.writeFileSync(AGENTS, agentsText, 'utf8');
}
check('post：预算测试后文件已精确还原（sha256 一致）',
  crypto.createHash('sha256').update(fs.readFileSync(AGENTS, 'utf8')).digest('hex') === beforeHash);

// ⑭ Bash 旁路（脚本写盘把 AGENTS.md 撑大）也要提醒
try {
  fs.writeFileSync(AGENTS, agentsText + '\n' + 'x'.repeat(padToSoft) + '\n', 'utf8');
  r = run('post', { tool_name: 'Bash', cwd: WS, tool_input: { command: 'python append.py' } });
  check('post：Bash 旁路也会触发预算提醒',
    r.code === 0 && r.json && /预算/.test(r.json.additionalContext || ''),
    JSON.stringify(r).slice(0, 300));
} finally {
  fs.writeFileSync(AGENTS, agentsText, 'utf8');
}
check('post：旁路预算测试后文件已精确还原',
  crypto.createHash('sha256').update(fs.readFileSync(AGENTS, 'utf8')).digest('hex') === beforeHash);

console.log(`\n结果：${pass}/${total} 通过` + (pass === total ? '（钩子判据全部成立）' : '（有判据不成立，别信这个钩子）'));
process.exit(pass === total ? 0 : 1);
