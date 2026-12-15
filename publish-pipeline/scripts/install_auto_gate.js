#!/usr/bin/env node
'use strict';
// install_auto_gate.js —— 安装/卸载本机自动门禁（pre-commit + 每日计划任务）
//
// 安装内容：
//   1) .git/hooks/pre-commit  —— 每次提交前跑 test-lane --run --staged（按暂存改动选测试，
//      共享面自动回落全量；1207 起不再无条件全量）
//   2) Windows 计划任务       —— 每天 08:50 跑 auto_gate_daily.js（test-lane 全量 + selfcheck）
//
// 不依赖 GitHub；只在公司机本地生效（.git/hooks 不入库）。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\install_auto_gate.js            # 安装两段
//   runtime\node\node.exe publish-pipeline\scripts\install_auto_gate.js --hook-only
//   runtime\node\node.exe publish-pipeline\scripts\install_auto_gate.js --task-only
//   runtime\node\node.exe publish-pipeline\scripts\install_auto_gate.js --time 09:10
//   runtime\node\node.exe publish-pipeline\scripts\install_auto_gate.js --uninstall   # 停用两段（钩子移档，任务删除）
//
// 关闭单次提交：git commit --no-verify  或  SKIP_PUBLISH_CENTER_GATE=1 git commit ...
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const WS = path.resolve(__dirname, '..', '..');
const GIT = process.env.GIT_EXE || 'git';
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => { const i = argv.indexOf(f); return i > -1 ? argv[i + 1] : d; };
const UNINSTALL = has('--uninstall');
const HOOK_ONLY = has('--hook-only');
const TASK_ONLY = has('--task-only');
const FORCE = has('--force');
const TASK_NAME = val('--task-name', 'PublishCenter-AutoGate');
const AT = val('--time', '08:50');
const MARK = 'PUBLISH-CENTER-AUTO-GATE';

function sh(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: WS, encoding: 'utf8' });
  return { ok: r.status === 0, status: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim() };
}
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function gitDir() {
  const r = sh(GIT, ['rev-parse', '--git-dir']);
  if (!r.ok) throw new Error('不是 git 仓库：' + r.out);
  return path.resolve(WS, r.out);
}
function archiveOldHook(hook) {
  const arch = path.join(WS, '_archive', 'git-hooks');
  fs.mkdirSync(arch, { recursive: true });
  const dst = path.join(arch, `pre-commit-${stamp()}.bak`);
  fs.renameSync(hook, dst);
  return dst;
}
function hookBody() {
  return [
    '#!/bin/sh',
    `# ${MARK} (installed by publish-pipeline/scripts/install_auto_gate.js)`,
    '# bypass: git commit --no-verify   or   SKIP_PUBLISH_CENTER_GATE=1 git commit ...',
    'if [ "${SKIP_PUBLISH_CENTER_GATE:-0}" = "1" ]; then echo "[gate] skipped by SKIP_PUBLISH_CENTER_GATE=1"; exit 0; fi',
    'ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "[gate] not in git repo"; exit 1; }',
    'cd "$ROOT" || exit 1',
    'NODE="$ROOT/runtime/node/node.exe"',
    '[ -f "$NODE" ] || NODE=node',
    'echo "[gate] check_tracked_secrets..."',
    '"$NODE" "$ROOT/publish-pipeline/scripts/check_tracked_secrets.js"',
    'rc=$?',
    'if [ $rc -ne 0 ]; then echo "[gate] secret scan FAILED (exit $rc). Fix, or bypass with: git commit --no-verify"; exit $rc; fi',
    'echo "[gate] check_large_files (warn-only)..."',
    '"$NODE" "$ROOT/publish-pipeline/scripts/check_large_files.js" || true',
    'echo "[gate] test-lane --run --staged (affected subset; shared files fall back to full)..."',
    '"$NODE" "$ROOT/publish-pipeline/lib/test-lane.js" --run --staged',
    'rc=$?',
    'if [ $rc -ne 0 ]; then echo "[gate] FAILED (exit $rc). Fix, or bypass with: git commit --no-verify"; fi',
    'exit $rc',
    '',
  ].join('\n');
}
function installHook() {
  const hooks = path.join(gitDir(), 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  const hook = path.join(hooks, 'pre-commit');
  if (fs.existsSync(hook)) {
    const cur = fs.readFileSync(hook, 'utf8');
    if (!cur.includes(MARK)) {
      const dst = archiveOldHook(hook);
      console.log(`[hook] 已有非本工具的 pre-commit，已移档：${path.relative(WS, dst)}`);
    }
  }
  fs.writeFileSync(hook, hookBody(), 'utf8');
  try { fs.chmodSync(hook, 0o755); } catch (e) { /* Windows 可忽略 */ }
  console.log(`[hook] 已安装：${path.relative(WS, hook)}`);
}
function taskQuery() {
  return sh('schtasks', ['/Query', '/TN', TASK_NAME, '/FO', 'LIST']);
}
function installTask() {
  const node = path.join(WS, 'runtime', 'node', 'node.exe');
  const script = path.join(WS, 'publish-pipeline', 'scripts', 'auto_gate_daily.js');
  const tr = `"${node}" "${script}"`;
  const q = taskQuery();
  if (q.ok && !FORCE) {
    console.log(`[task] 已存在 ${TASK_NAME}，跳过（加 --force 覆盖）：`);
    console.log(q.out.split(/\r?\n/).slice(0, 8).join('\n'));
    return;
  }
  const r = sh('schtasks', ['/Create', '/TN', TASK_NAME, '/TR', tr, '/SC', 'DAILY', '/ST', AT, '/F']);
  if (!r.ok) {
    console.log('[task] 创建失败（可能需要管理员权限）：' + r.out);
    console.log(`[task] 手动命令：schtasks /Create /TN "${TASK_NAME}" /TR '${tr}' /SC DAILY /ST ${AT} /F`);
    return;
  }
  const v = taskQuery();
  console.log(`[task] 已创建：${TASK_NAME}，每天 ${AT}`);
  console.log(v.ok ? v.out.split(/\r?\n/).slice(0, 10).join('\n') : '(查询不到任务，请用任务计划程序确认)');
}
function uninstall() {
  const hook = path.join(gitDir(), 'hooks', 'pre-commit');
  if (fs.existsSync(hook)) {
    const cur = fs.readFileSync(hook, 'utf8');
    if (cur.includes(MARK)) {
      const dst = archiveOldHook(hook);
      console.log(`[hook] 已移档：${path.relative(WS, dst)}`);
    } else {
      console.log('[hook] 现有 pre-commit 不是本工具安装的，未改动');
    }
  } else {
    console.log('[hook] 未安装');
  }
  const q = taskQuery();
  if (q.ok) {
    const r = sh('schtasks', ['/Delete', '/TN', TASK_NAME, '/F']);
    console.log(r.ok ? `[task] 已删除：${TASK_NAME}` : `[task] 删除失败：${r.out}`);
  } else {
    console.log('[task] 未安装');
  }
}

function main() {
  if (UNINSTALL) { uninstall(); return; }
  if (!TASK_ONLY) installHook();
  if (!HOOK_ONLY) installTask();
  console.log('\n关闭方法：');
  console.log('  单次提交绕过：git commit --no-verify');
  console.log('  单次提交绕过：SKIP_PUBLISH_CENTER_GATE=1 git commit ...');
  console.log('  全部停用：runtime\\node\\node.exe publish-pipeline\\scripts\\install_auto_gate.js --uninstall');
}

try { main(); } catch (e) { console.error('[install_auto_gate] ' + (e && e.message || e)); process.exit(1); }