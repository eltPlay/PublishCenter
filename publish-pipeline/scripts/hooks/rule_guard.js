#!/usr/bin/env node
// rule_guard.js —— ZCode 钩子：改规则文件时自动跑完整性检查（0915 三次 Edit 事故的机械化防线）
//
// ⚠⚠ 0924 状态：**宿主 ZCode 已卸载 ⇒ 本脚本当前无人调用**（`.zcode/config.json` 已归档
//   `_archive/202609/zcode-retired-20260924/dot-zcode/`）。**故意不删**：
//   ① 判据仍然对（畸形行 + 必备规则标记 + 体积预算，实现在 `../rule-checks.js`，与 selfcheck「1h」同源）；
//   ② `test-rule-guard.js` 是这套判据的正反双向测试，`selfcheck` 依赖这两个文件存在；
//   ③ 换宿主（Qoder/OpenCode 的 hooks）时只改 stdin 字段名与挂法，不改判据。
//   在此之前，规则文件完整性的**唯一防线是 `check_rule_integrity.js` + `selfcheck`「1h」——改完必手工跑**。
//
// 挂法（<repo>/.zcode/config.json，注意 configuration hooks 必须 hooks.enabled: true）：
//   hooks.events.PreToolUse  matcher "Edit|Write"  → 本脚本 --mode pre   （模拟这次编辑，会破坏完整性就 deny）
//   hooks.events.PostToolUse matcher "Edit|Write"  → 本脚本 --mode post  （对真实文件复检，坏了把结论注入对话）
//
// 为什么两条都要：PostToolUse 挡不住（编辑已发生，输出 schema 只支持 additionalContext），
// 所以防线放在 PreToolUse——先模拟 tool_input 的结果，能拦就拦；PostToolUse 只作兜底复检。
//
// 入参：stdin 收 ZCode 的钩子 JSON（tool_name / tool_input / cwd），字段名来自 bundle 实测。
// 出口：PreToolUse 破坏完整性 → 输出 {"hookEventName":"PreToolUse","permissionDecision":"deny",...}（退出码 0）
//       PostToolUse 发现问题   → 输出 {"hookEventName":"PostToolUse","additionalContext":"..."}（退出码 0）
//       一切正常 / 不在受检范围 / 内部异常 → 静默退出 0（内部异常会额外注入一条可见警告，不许静默当没检查）
//
// 免打扰开关：临时文件/rule_guard_off 存在 或 环境变量 RULE_GUARD=off → 跳过（有意删规则时用）

const fs = require('fs');
const path = require('path');

const WS = path.resolve(__dirname, '..', '..', '..');           // publish-pipeline/scripts/hooks → 工作空间根
const checks = require(path.join(__dirname, '..', 'rule-checks.js'));

const argv = process.argv.slice(2);
const mode = (argv[argv.indexOf('--mode') + 1] || 'post').toLowerCase();

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const viaFile = path.join(WS, '临时文件', 'rule_guard_off');

function readStdin() {
  try { return JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return {}; }
}

// 始终先读干净 stdin，避免管道阻塞
const payload = readStdin();

function main() {
  if (process.env.RULE_GUARD === 'off' || fs.existsSync(viaFile)) return;   // 显式豁免

  const tool = payload.tool_name || '';
  const input = payload.tool_input || {};

  // 旁路复检：Bash/python 等也可能改规则文件（sed -i、重定向、脚本写盘），
  // 这类没有 file_path 可看 → 整体复检一遍受检文件（几百 KB，百毫秒级，值得）
  if (mode === 'post' && !/^(Edit|Write|ApplyPatch)$/.test(tool)) {
    const bad = [];
    for (const f of checks.FILES) {
      if (!fs.existsSync(f.file)) continue;
      const res = checks.checkText(fs.readFileSync(f.file, 'utf8'), f.rules);
      if (!res.ok) bad.push(checks.describe(f.rel, res));
    }
    if (bad.length) {
      out({
        hookEventName: 'PostToolUse',
        additionalContext:
          `⚠ 规则文件完整性守卫（旁路复检，刚跑的是 ${tool}）：${bad.join('；')}\n` +
          `请立刻修正，改完跑 runtime\\node\\node.exe publish-pipeline\\scripts\\check_rule_integrity.js 复核。`,
      });
    } else {
      budgetPostCheck();   // 完整性没问题时，仍要看指令文件有没有被脚本撑过加载预算
    }
    return;
  }

  if (!/^(Edit|Write|ApplyPatch)$/.test(tool)) return;

  const raw = input.file_path || input.path;
  if (typeof raw !== 'string' || !raw) return;
  const abs = path.resolve(payload.cwd && path.isAbsolute(raw) === false ? payload.cwd : WS, raw);
  const rel = path.relative(WS, abs);
  if (rel.startsWith('..')) return;                                        // 工作空间之外不管
  const ruleSet = checks.ruleSetFor(rel);
  if (ruleSet === undefined) return;                                       // 不在受检范围（如随手写文章 md）

  // 目标文本：pre = 模拟编辑结果；post = 磁盘现状
  let text;
  if (mode === 'pre') {
    if (tool === 'Write') {
      text = typeof input.content === 'string' ? input.content : null;
    } else {
      if (!fs.existsSync(abs)) return;                                     // 新文件（Edit 不会新建）
      const current = fs.readFileSync(abs, 'utf8');
      text = checks.simulateEdit(current, input);                          // 锚点对不上 → null，交给工具自己报错
    }
  } else {
    if (!fs.existsSync(abs)) return;
    text = fs.readFileSync(abs, 'utf8');
  }
  if (text === null || text === undefined) return;

  const res = checks.checkText(text, ruleSet);
  if (!res.ok) {
    const why = checks.describe(rel, res);
    if (mode === 'pre') {
      // 拦在动手前：说明白怎么改才对，别只说"不行"
      out({
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          `⛔ 规则文件完整性守卫拦下这次 ${tool}：${why}\n` +
          `改法：插条目时 old_string 取**一整个行**、new_string = 原行 + 换行 + 新条目（原行必须原样写回）；` +
          `确要删规则时先建 临时文件/rule_guard_off 再改、改完删掉并更新 rule-checks.js 的清单。` +
          `按旧节名引用见 AGENTS.md 文首「旧节名 → 新位置」。`,
      });
    } else {
      out({
        hookEventName: 'PostToolUse',
        additionalContext:
          `⚠ 规则文件完整性守卫（复检）：${why}\n` +
          `请立刻修正（畸形行要合并回上一条规则；误删的规则要补回），改完跑 ` +
          `runtime\\node\\node.exe publish-pipeline\\scripts\\check_rule_integrity.js 复核。`,
      });
    }
    return;
  }

  // ---- 指令文件加载预算（0916 新增）：AGENTS.md 是唯一进上下文的指令文件，别撑过 100 KB ----
  // 只有 AGENTS.md 有加载预算（规范/ 各册不进上下文、不受此限，往那儿搬内容永远安全）。
  if (rel.replace(/\\/g, '/') === 'AGENTS.md') {
    const b = checks.budgetOf(text);
    if (mode === 'pre' && b.over) {
      // 硬门：这个改动会让 AGENTS.md 超过 100 KB → 拦在动手前（否则超出的部分静默不进会话）
      out({
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '⛔ 指令文件加载预算守卫拦下这次 ' + tool + '：' + checks.budgetAdvice(b),
      });
    } else if (b.over || b.softHit) {
      // post 提醒（或 pre 但已超限的前置状态）：提醒但不拦，别拖慢日常写作
      out({
        hookEventName: 'PostToolUse',
        additionalContext: '⚠ ' + checks.budgetAdvice(b),
      });
    }
    return;
  }
}

function budgetPostCheck() {
  // 旁路（Bash/脚本写盘）也要看预算：这类没有 file_path 可模拟，只能对磁盘现状判
  const agents = path.join(WS, 'AGENTS.md');
  if (!fs.existsSync(agents)) return;
  const b = checks.budgetOf(fs.readFileSync(agents, 'utf8'));
  if (b.over || b.softHit) out({ hookEventName: 'PostToolUse', additionalContext: '⚠ ' + checks.budgetAdvice(b) });
}

try {
  main();
} catch (e) {
  // 内部异常**不许静默**（"检查没生效却看着像通过"是本族最阴的毛病）：注入一条可见警告，但不阻断工作
  try {
    if (mode === 'post') {
      out({ hookEventName: 'PostToolUse', additionalContext: `⚠ 规则完整性守卫自身异常（本次未完成检查）：${String(e.message).slice(0, 160)}` });
    } else {
      out({ hookEventName: 'PreToolUse', additionalContext: `⚠ 规则完整性守卫自身异常（本次未做预检，未阻拦）：${String(e.message).slice(0, 160)}` });
    }
  } catch { /* 连输出都失败就只能作罢 */ }
}
process.exit(0);
