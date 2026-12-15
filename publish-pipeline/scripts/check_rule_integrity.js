// check_rule_integrity.js —— 规则文件完整性体检（0915 三次 Edit 事故后固化）
//
// 为什么要有：0915 一个会话内连踩三次同类事故，都是「想在某条规则旁边插一条新规则，
// 却用 Edit 的替换语义去模拟插入」造成的，而**两次的检测手段都只覆盖当时那一种症状**：
//   ① AGENTS.md：old_string 只取行首片段 → 原行剩余部分被拼到新内容后面，成了以「：」开头的孤立行；
//   ② 应用侧 MEMORY.md：同样手法 → 同样症状（孤立行）；
//   ③ AGENTS.md：old_string 取了整行（含换行）但 new_string 忘了把原行原样写回 → **整条规则被删掉**。
// ③ 与前两条症状不同（删除不会留下畸形行），所以当时那套「扫畸形行」的检查**看不见它**——
// 这正是「只测刚见过的失败模式」的典型盲区。本脚本同时钉住两种症状：
//   A. 畸形行（孤立行）：行首直接是标点/作废标记 = 上一条规则被截断的残骸；
//   B. 规则消失：核心规则文件的「必须存在的规则标记」清单，缺一个即报红。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\check_rule_integrity.js [--report <日志>]
//   退出码 0 = 两种症状都没有；1 = 有（日志里给出文件名与行号）。

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..', '..');
const HOME = process.env.USERPROFILE || os.homedir();
// 检查逻辑与受检清单都在 rule-checks.js（唯一一份，钩子共用）——必须在本文件定义 FILES 之前引入
const checks = require('./rule-checks.js');

// 受检文件：规则/记忆类 markdown（日志是自由散文，畸形行无害，不检）
// 清单**只有一份**（rule-checks.js 的 FILES），钩子与命令行共用
// --file <路径> [--label <标签>] [--rules agents|appmem] 可只检一个文件（供正反双向测试指向沙盒副本）
const argOf = (f) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : null; };
const onlyFile = argOf('--file');
const FILES = onlyFile
  ? [{ label: argOf('--label') || path.basename(onlyFile), file: path.resolve(onlyFile), rules: argOf('--rules') }]
  : checks.FILES;

const out = [];
const say = (s) => { out.push(s); console.log(s); };
const problems = [];

say('===== 规则文件完整性体检 =====');
for (const { label, file, rules } of FILES) {
  if (!fs.existsSync(file)) { problems.push(label + '：文件不存在'); continue; }
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const res = checks.checkText(text, rules);
  const orphans = res.orphans;
  const ruleSetMissing = res.ruleSetUnknown;
  if (ruleSetMissing) problems.push(`${label}：规则清单名「${rules}」不存在（配置错误，检查 FILES.rules 与 rule-checks.js 的 REQUIRED 键名是否一致）`);
  const list = rules && !ruleSetMissing ? checks.REQUIRED[rules] : null;
  const missing = res.missing;
  const size = (Buffer.byteLength(text, 'utf8') / 1024).toFixed(1);
  // 标记质量提示：非唯一的标记会让"规则被删"检测变弱（它在别处也被引用）——如实报，别假装很牢
  const weakNote = res.weak && res.weak.length ? `（⚠ ${res.weak.length} 项标记非唯一，删除检测偏弱：${res.weak[0]}）` : '';
  // 1102 F3：未配清单从「提示」升为「问题」——提示没人看，而它意味着这个文件**什么都没验**。
  const noList = !list && !ruleSetMissing;
  if (noList) problems.push(`${label}：未配规则清单，本轮只检畸形行（整节/整条被吃掉查不出来）`);
  const isSpec = /^spec:/.test(String(rules || ''));
  const ruleNote = ruleSetMissing ? `❌ 规则清单名「${rules}」不存在`
    : (noList ? '❌ 未配规则清单（只检畸形行＝规则丢了也不知道）'
      : (missing.length ? '' : `必备${isSpec ? '小节' : '规则标记'} ${list.length} 项齐备${weakNote}`));

  if (!orphans.length && !missing.length) {
    say(`✅ ${label}（${size} KB / ${lines.length} 行）畸形行 0${ruleNote ? '，' + ruleNote : ''}`);
  } else {
    say(`❌ ${label}（${size} KB / ${lines.length} 行）`);
    orphans.forEach((o) => { say(`     畸形行 L${o.n}：${o.text}`); problems.push(`${label} 畸形行 L${o.n}`); });
    missing.forEach((m) => {
      // 1102 F3：册子的锚点是 \`## 标题\`，说「小节」比说「规则」准确
      const isHead = m.startsWith('## ');
      say(isHead ? `     小节消失：缺标题「${m.slice(3)}」` : `     规则消失：缺「${m}」`);
      problems.push(isHead ? `${label} 缺小节「${m.slice(3)}」` : `${label} 缺规则「${m}」`);
    });
  }
}
// 1201：改完规则文件顺带验「一条经验一处正文」——经验正本名册与判重，判红即算问题。
//   ⚠ 本条暂挂在这里而不是 selfcheck「1bg」：runtime/selfcheck.js 长期是别的会话的未提交改动，
//   提交它会连带提走他人的活（见 规范/经验正本/待收口队列.md 的 Q0）。
try {
  const ecGate = path.join(__dirname, 'check_experience_canon.js');
  if (fs.existsSync(ecGate)) {
    const r = require('child_process').spawnSync(process.execPath, [ecGate], { encoding: 'utf8', timeout: 240000 });
    const tail = String(r.stdout || '') + String(r.stderr || '');
    if (r.status !== 0) {
      const reds = tail.split(/\r?\n/).filter((l) => l.trim().startsWith('❌')).slice(0, 8);
      say('\n❌ 经验正本唯一性：' + (reds.length ? reds.length + ' 项判负' : '未通过（exit ' + r.status + '）'));
      reds.forEach((l) => say('   ' + l.trim()));
      problems.push('经验正本唯一性未通过（' + (reds[0] || 'exit ' + r.status).trim().slice(0, 100) + '）');
    } else {
      const line = tail.split(/\r?\n/).find((l) => l.includes('条登记')) || '通过';
      say('\n✅ 经验正本唯一性：' + line.trim());
    }
  } else {
    problems.push('check_experience_canon.js 不见了（经验正本唯一性门禁）');
  }
} catch (e) { problems.push('经验正本门禁跑不动: ' + String(e.message).slice(0, 120)); }

// 1211：判据清单试点门——判据外置后，验符号/真值/附录/作废标记/一处正文没各写各的。
//   同样暂挂这里（不碰 selfcheck.js 的他人未提交活），清单为空时该门自行退 0。
try {
  const amGate = path.join(__dirname, 'check_anchor_manifest.js');
  if (fs.existsSync(amGate)) {
    const r = require('child_process').spawnSync(process.execPath, [amGate], { encoding: 'utf8', timeout: 240000 });
    const tail = String(r.stdout || '') + String(r.stderr || '');
    if (r.status !== 0) {
      const reds = tail.split(/\r?\n/).filter((l) => l.trim().startsWith('❌')).slice(0, 8);
      say('\n❌ 判据清单四道断言：' + (reds.length ? reds.length + ' 项判负' : '未通过（exit ' + r.status + '）'));
      reds.forEach((l) => say('   ' + l.trim()));
      problems.push('判据清单四道断言未通过（' + (reds[0] || 'exit ' + r.status).trim().slice(0, 100) + '）');
    } else {
      const line = tail.split(/\r?\n/).find((l) => l.includes('条登记')) || '通过';
      say('\n✅ 判据清单四道断言：' + line.trim());
    }
  } else {
    problems.push('check_anchor_manifest.js 不见了（判据清单试点门）');
  }
} catch (e) { problems.push('判据清单门跑不动: ' + String(e.message).slice(0, 120)); }

say(`\n结果：${FILES.length} 个受检文件，问题 ${problems.length} 处`);
if (problems.length) say('问题清单：\n' + problems.map((p) => '  ✗ ' + p).join('\n'));

const ri = process.argv.indexOf('--report');
if (ri >= 0 && process.argv[ri + 1]) {
  const p = path.resolve(process.argv[ri + 1]);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, out.join('\n') + '\n', 'utf8');
  console.log(`（报告已写入 ${p}）`);
}
process.exit(problems.length ? 1 : 0);
