#!/usr/bin/env node
/**
 * scripts/wb_anchor.js —— 工作区回退锚点（手动触发，1208）。
 *
 * 为什么不是计划任务/分支：周备份要的是「出事时能回到某天的工作区（含未提交改动）」，
 * 落成分支会进 git 历史、被推送、被误合并；这里只用一个 refs/wb-weekly/<YYYYMMDD> 指向
 * `git stash create -u` 生成的快照提交，不建分支、不加计划任务。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\wb_anchor.js save
 *   ... list
 *   ... restore --date 20261208 [--dry-run]
 *
 * 语义与边界：
 *   · save 用 `git stash create <备注>`：包含**已跟踪文件**的已暂存/未暂存改动 + **未跟踪文件**。
 *     未跟踪靠临时索引（GIT_INDEX_FILE，复制自当前 index 再 `git add -A`）纳入，
 *     **不碰真实索引**（不改你的 git add 状态）；.gitignore 忽略的文件（node_modules/凭据/日志等）永远不进快照。
 *   · 同一天重复 save 会更新当天 ref（保留最新一次），并在输出里说明旧 sha。
 *   · restore 用 `git stash apply --index <ref>`，**不会** reset/丢弃当前改动；
 *     当前工作区若已有同名改动会冲突，脚本原样打印 git 的输出，ref 保留不删。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const GIT = (() => {
  const bundled = path.join(ROOT, 'runtime', 'git', 'cmd', 'git.exe');
  return fs.existsSync(bundled) ? bundled : 'git';
})();
const REF_PREFIX = 'refs/wb-weekly/';

function git(args, opts) {
  return spawnSync(GIT, args, Object.assign({
    cwd: ROOT, encoding: 'utf8', timeout: 120000,
    env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }),
  }, opts || {}));
}

function fail(msg, r) {
  console.error('❌ ' + msg);
  if (r && (r.stderr || r.stdout)) console.error(String(r.stderr || r.stdout).trim());
  return 1;
}

function pad(n) { return String(n).padStart(2, '0'); }
function today() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

function save(note) {
  const gitDir = path.join(ROOT, '.git');
  if (!fs.existsSync(gitDir)) return fail('当前目录不是 git 仓库：' + ROOT);
  const date = today();
  const realIndex = path.join(gitDir, 'index');
  const tmpIdx = path.join(gitDir, 'wb-anchor-index-' + process.pid);
  const base = path.basename(tmpIdx);
  const cleanup = () => {
    for (const f of [tmpIdx, tmpIdx + '.lock']) { try { fs.unlinkSync(f); } catch (_) {} }
    try {
      for (const n of fs.readdirSync(gitDir)) {
        if (n.startsWith(base + '.stash.')) { try { fs.unlinkSync(path.join(gitDir, n)); } catch (_) {} }
      }
    } catch (_) {}
  };
  let sha = '';
  try {
    // 复制真实索引到临时索引，再在临时索引里 add -A：未跟踪文件因此进入 stash，
    // 而真实索引（你当前的 git add 状态）一个字节都不动。
    if (fs.existsSync(realIndex)) fs.copyFileSync(realIndex, tmpIdx);
    const env = Object.assign({}, process.env, { GIT_INDEX_FILE: tmpIdx, GIT_TERMINAL_PROMPT: '0' });
    if (!fs.existsSync(tmpIdx)) {
      const rt = git(['read-tree', 'HEAD'], { env });
      if (rt.status !== 0) return fail('初始化临时索引失败（仓库还没有 HEAD？）', rt);
    }
    const ad = git(['add', '-A'], { env, timeout: 300000 });
    if (ad.status !== 0) return fail('临时索引 git add -A 失败（真实索引未被修改）', ad);
    const st = git(['stash', 'create', note || ('wb-anchor ' + date)], { env, timeout: 300000 });
    if (st.status !== 0) return fail('git stash create 失败', st);
    sha = String(st.stdout || '').trim();
  } finally {
    cleanup();
  }
  if (!sha) {
    console.log('工作区干净（含未跟踪文件都没有改动），未创建锚点。');
    return 0;
  }
  const ref = REF_PREFIX + date;
  const old = String(git(['rev-parse', '--verify', '--quiet', ref]).stdout || '').trim();
  const up = git(['update-ref', ref, sha]);
  if (up.status !== 0) return fail('git update-ref 失败：' + ref, up);
  console.log('✅ 锚点已保存：' + ref + ' -> ' + sha.slice(0, 12));
  if (old && old !== sha) console.log('   同日旧锚点已被更新（' + old.slice(0, 12) + ' → ' + sha.slice(0, 12) + '）');
  if (note) console.log('   备注：' + note);
  console.log('   还原：runtime\\node\\node.exe publish-pipeline\\scripts\\wb_anchor.js restore --date ' + date);
  return 0;
}

function list() {
  const r = git(['for-each-ref', '--sort=-refname',
    '--format=%(refname:short)|%(objectname:short)|%(committerdate:iso8601)|%(subject)',
    REF_PREFIX]);
  if (r.status !== 0) return fail('读 refs/wb-weekly 失败', r);
  const lines = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  if (!lines.length) {
    console.log('还没有锚点。建立：runtime\\node\\node.exe publish-pipeline\\scripts\\wb_anchor.js save');
    return 0;
  }
  console.log('工作区回退锚点（refs/wb-weekly）');
  for (const ln of lines) {
    const [ref, sha, date, ...subj] = ln.split('|');
    console.log('  ' + ref.replace('wb-weekly/', '') + '  ' + sha + '  ' + date + '  ' + subj.join('|'));
  }
  return 0;
}

function restore(args) {
  const di = args.indexOf('--date');
  const date = di >= 0 ? args[di + 1] : (args.find((a) => /^\d{8}$/.test(a)) || '');
  if (!/^\d{8}$/.test(date || '')) return fail('用法：restore --date YYYYMMDD [--dry-run]');
  const ref = REF_PREFIX + date;
  const v = git(['rev-parse', '--verify', '--quiet', ref]);
  const sha = String(v.stdout || '').trim();
  if (v.status !== 0 || !sha) return fail('没有该日期的锚点：' + ref);
  const cmd = ['stash', 'apply', '--index', sha];
  if (args.includes('--dry-run')) {
    console.log('将执行：git ' + cmd.join(' '));
    return 0;
  }
  console.log('正在还原 ' + ref + '（' + sha.slice(0, 12) + '）……');
  const r = git(cmd, { timeout: 300000 });
  if (r.status === 0) {
    console.log('✅ 已应用锚点内容（当前改动未被丢弃）。');
    console.log('   若有冲突：按 git 输出处理，锚点本身仍在 ' + ref + '。');
    return 0;
  }
  return fail('应用锚点失败（当前工作区可能有冲突改动；锚点未删除）', r);
}

function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'list';
  if (cmd === 'save') {
    const ni = args.indexOf('--note');
    return save(ni >= 0 ? args[ni + 1] : '');
  }
  if (cmd === 'list') return list();
  if (cmd === 'restore') return restore(args);
  console.log('用法：');
  console.log('  wb_anchor.js save [--note "…"]');
  console.log('  wb_anchor.js list');
  console.log('  wb_anchor.js restore --date YYYYMMDD [--dry-run]');
  return 2;
}

process.exit(main());
