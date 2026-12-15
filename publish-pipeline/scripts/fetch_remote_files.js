#!/usr/bin/env node
// fetch_remote_files.js —— 一条命令完成「客户机取回 → 逐文件校验 → 门禁子集 → 单笔提交」（1207）。
//
// 背景：过去这一步由模型一步步发起（取数命令、等回执、逐文件核 hash、跑门禁、再提交），
// 一轮十几分钟且中间任何一步都要人/模型重新决策。本脚本把整条链路收成一次调用：
//
//   runtime\node\node.exe publish-pipeline\scripts\fetch_remote_files.js \
//     --machine longding --files "产物库/文档/示例企业D/2026-12/a.md,临时文件/b.txt"
//   runtime\node\node.exe publish-pipeline\scripts\fetch_remote_files.js \
//     --machine longding --dir 产物库/文档/示例企业D/2026-12 --commit
//
// 传输走 8443 共享 HTTP（deploy_http_server.js）：
//   公司机写 <ShareRoot>/fetch-requests/<runId>.json → wb_cmd 投一条小命令 →
//   客户机 GET /dl/fetch-requests/<runId>.json → 逐文件 PUT /ul/<机器>/_fetch/<runId>/<rel>
//   ＋PUT <runId>.manifest.json（sha256+字节数）→ 公司机从 return/<机器>/_fetch/ 读回校验。
//
// 退出码（失败原因必须能脚本化判断）：
//   0 成功（含「未带 --commit」与「文件无变化」）
//   1 本机写文件/写请求失败
//   2 参数或清单格式错误
//   3 队列/回执/8443 传输失败或超时
//   4 SHA256/字节数/清单覆盖不一致
//   5 门禁子集未通过（不提交）
//   6 git add/commit 失败
//
// 用法要点：
//   --dry-run     只打印计划：不写请求文件、不入队、不落盘、不跑门禁、不提交
//   --commit      校验与门禁都通过后，只 git add/commit 本次清单内的文件，单笔提交
//   不带 --commit 时只落盘，不提交（默认行为）
//   清单文件一行一个仓库相对路径；空行与 # 开头行忽略
//
// 文档正本：`规范/发布打包与迁移.md`「内网客户机双向更新通道」；回归：`test-fetch-remote-files.js`。

'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const core = require('../lib/remote-fetch');

const WS = path.resolve(__dirname, '..', '..');

function failUsage(msg) {
  process.stderr.write(`[fetch] ${msg}\n`);
  process.stdout.write('取回 0 个 | 校验 未执行 | 门禁 未跑 | 未提交（参数错误）\n');
  process.exit(core.EXIT.USAGE);
}

function usage() {
  return `用法：
  runtime\\node\\node.exe publish-pipeline\\scripts\\fetch_remote_files.js --machine <机器> (--files <a,b> | --list <文件> | --dir <目录>) [选项]

必填：
  --machine <名>          客户机标识（与 8443 机器白名单、D:\\wbops\\machine.txt 一致）
  文件来源至少一项：
    --files <a,b,c>       逗号分隔的仓库相对路径
    --list <文件>         清单文件，一行一个仓库相对路径（空行与 # 开头忽略）
    --dir <目录>          仓库相对目录；客户机递归枚举后上传

选项：
  --dry-run               干跑：不写请求、不入队、不落盘
  --commit                校验与门禁通过后，只提交本次取回的文件（单笔）
  --commit-message <文本> 自定义提交信息
  --workspace <目录>      落盘/门禁/git 的工作空间根（默认本仓）
  --base-url <url>        8443 地址（默认 http://203.0.113.10:8443）
  --share-root <目录>     8443 下行根（默认 D:\\path\\to\\ops-share\\deploy）
  --return-root <目录>    8443 上行回执根（默认 D:\\path\\to\\ops-share\\wbops\\return）
  --remote-root <目录>    客户机工作空间根（默认 D:\\path\\to\\workspace）
  --remote-token-file <文件>        客户机按机令牌（默认 D:\\wbops\\machine-token.txt）
  --remote-shared-token-file <文件> 客户机共享令牌兜底（默认 D:\\wbops\\channel-token.txt）
  --timeout <秒>          客户机命令超时（默认 900）
  --wait <秒>             公司机等待回执上限（默认 timeout+180，最多 1800）
  --run-id <id>           指定本次 runId（默认自动生成）
  --wb-cmd <路径>         wb_cmd.ps1 路径（默认本仓 publish-pipeline\\scripts\\wb_cmd.ps1）
  --help                  打印本帮助

退出码：0 成功 / 1 本机 IO / 2 参数 / 3 传输 / 4 校验 / 5 门禁 / 6 提交。`;
}

function parseArgs(argv) {
  const out = { files: [], dirs: [] };
  const take = (i, name) => {
    if (i + 1 >= argv.length) throw new Error(`${name} 缺少值`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--dry-run') { out.dryRun = true; continue; }
    if (a === '--commit') { out.commit = true; continue; }
    if (a === '--machine') { out.machine = take(i, a); i++; continue; }
    if (a === '--files') { out.files.push(...take(i, a).split(',').map((s) => s.trim()).filter(Boolean)); i++; continue; }
    if (a === '--list') { out.list = take(i, a); i++; continue; }
    if (a === '--dir') { out.dirs.push(take(i, a)); i++; continue; }
    if (a === '--commit-message') { out.commitMessage = take(i, a); i++; continue; }
    if (a === '--workspace') { out.wsRoot = take(i, a); i++; continue; }
    if (a === '--base-url') { out.baseUrl = take(i, a); i++; continue; }
    if (a === '--share-root') { out.shareRoot = take(i, a); i++; continue; }
    if (a === '--return-root') { out.returnRoot = take(i, a); i++; continue; }
    if (a === '--remote-root') { out.remoteRoot = take(i, a); i++; continue; }
    if (a === '--remote-token-file') { out.remoteTokenFile = take(i, a); i++; continue; }
    if (a === '--remote-shared-token-file') { out.remoteSharedTokenFile = take(i, a); i++; continue; }
    if (a === '--timeout') { out.timeoutSec = Number(take(i, a)); i++; continue; }
    if (a === '--wait') { out.waitSec = Number(take(i, a)); i++; continue; }
    if (a === '--run-id') { out.runId = take(i, a); i++; continue; }
    if (a === '--wb-cmd') { out.wbCmd = take(i, a); i++; continue; }
    throw new Error(`未知参数：${a}`);
  }
  return out;
}

function writeRequest({ shareRoot, runId, request }) {
  const dir = path.join(shareRoot, 'fetch-requests');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${runId}.json`);
  fs.writeFileSync(file, JSON.stringify(request, null, 2), 'utf8');
  return file;
}

function cleanupRequest({ shareRoot, runId }) {
  const file = path.join(shareRoot, 'fetch-requests', `${runId}.json`);
  try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

function parseLastJson(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '').trim();
  const lines = clean.split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try { return JSON.parse(line); } catch (_) { /* 继续看更早的行 */ }
  }
  return null;
}

function readReceipt(returnRoot, machine, id) {
  const file = path.join(returnRoot, machine, 'inbox-out', `${id}.json`);
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return null; }
}

function queueAndWait(opts) {
  const wbCmd = opts.wbCmd || path.join(WS, 'publish-pipeline', 'scripts', 'wb_cmd.ps1');
  if (!fs.existsSync(wbCmd)) throw new Error(`wb_cmd.ps1 不存在：${wbCmd}`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-remote-cmd-'));
  const cmdFile = path.join(tmpDir, 'command.ps1');
  fs.writeFileSync(cmdFile, opts.script, 'utf8');
  const ps = process.env.WB_POWERSHELL || 'powershell.exe';
  const args = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', wbCmd,
    '-Action', 'new', '-Lane', 'system', '-Machine', opts.machine,
    '-CmdFile', cmdFile,
    '-Note', `fetch_remote_files ${opts.runId}`,
    '-TimeoutSec', String(opts.timeoutSec),
    '-WaitSec', String(opts.waitSec),
    '-Json', '-Tag', 'fetch',
  ];
  let res;
  try {
    res = spawnSync(ps, args, {
      cwd: opts.wsRoot, encoding: 'utf8', timeout: (opts.waitSec + 120) * 1000, maxBuffer: 8 * 1024 * 1024,
    });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* 临时命令文件清理失败不影响结果 */ }
  }
  if (res.error) {
    return { ok: false, error: `wb_cmd 启动/等待失败：${res.error.message}` };
  }
  const json = parseLastJson(res.stdout);
  if (!json || !json.id) {
    const detail = `${res.stdout || ''}${res.stderr || ''}`.trim().split(/\r?\n/).filter(Boolean).slice(-6).join('\n');
    return { ok: false, error: `wb_cmd 未返回可用 JSON（exit=${res.status}）${detail ? '：\n' + detail : ''}` };
  }
  if (json.waitExpired) {
    return { ok: false, cmdId: json.id, error: `等待回执超时（命令 ${json.id} 仍在队列，不会自动取消）` };
  }
  const receipt = readReceipt(opts.returnRoot, opts.machine, json.id);
  if (!receipt) {
    return { ok: false, cmdId: json.id, error: `回执文件不存在：${path.join(opts.returnRoot, opts.machine, 'inbox-out', json.id + '.json')}` };
  }
  const item = Array.isArray(json.items) ? json.items[0] : null;
  const receiptFailed = Number(receipt.exit) !== 0 || receipt.timedOut === true ||
    (item && item.state && item.state !== 'ok');
  return { ok: true, cmdId: json.id, receipt, receiptFailed };
}

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (e) { failUsage(e.message); }
  if (args.help) { process.stdout.write(usage() + '\n'); process.exit(0); }

  const files = args.files.slice();
  if (args.list) {
    let text;
    try { text = fs.readFileSync(path.resolve(args.list), 'utf8'); }
    catch (e) { failUsage(`读清单失败：${e.message}`); }
    const parsed = core.parseListText(text);
    if (parsed.errors.length) {
      failUsage(`清单格式错误：\n  ${parsed.errors.join('\n  ')}`);
    }
    files.push(...parsed.files);
  }

  const opts = {
    machine: args.machine,
    files,
    dirs: args.dirs,
    runId: args.runId,
    dryRun: !!args.dryRun,
    commit: !!args.commit,
    commitMessage: args.commitMessage,
    wsRoot: path.resolve(args.wsRoot || WS),
    shareRoot: path.resolve(args.shareRoot || 'D:\\path\\to\\ops-share\\deploy'),
    returnRoot: path.resolve(args.returnRoot || 'D:\\path\\to\\ops-share\\wbops\\return'),
    baseUrl: args.baseUrl || 'http://203.0.113.10:8443',
    remoteRoot: args.remoteRoot || 'D:\\path\\to\\workspace',
    remoteTokenFile: args.remoteTokenFile,
    remoteSharedTokenFile: args.remoteSharedTokenFile,
    timeoutSec: args.timeoutSec == null ? 900 : args.timeoutSec,
    waitSec: args.waitSec == null ? Math.min(1800, (args.timeoutSec == null ? 900 : args.timeoutSec) + 180) : args.waitSec,
    log: (m) => process.stderr.write(m + '\n'),
  };

  if (!Number.isInteger(opts.timeoutSec) || opts.timeoutSec < 1) {
    failUsage('--timeout 必须是正整数秒');
  }
  if (!Number.isInteger(opts.waitSec) || opts.waitSec < 1 || opts.waitSec > 1800) {
    failUsage('--wait 必须是 1..1800 的整数秒（wb_cmd 的上限）');
  }
  if (!/^https?:\/\//i.test(opts.baseUrl)) {
    failUsage('--base-url 必须以 http:// 或 https:// 开头');
  }

  const deps = {
    writeRequest,
    cleanupRequest,
    queueAndWait,
    runGates: (wsRoot) => core.runGates(wsRoot, opts.log),
    commitFiles: (wsRoot, rels, msg) => core.commitFetched(wsRoot, rels, msg, opts.log),
  };

  let result;
  try {
    result = core.runFetch(opts, deps);
  } catch (e) {
    process.stderr.write(`[fetch] 未捕获异常：${e && e.stack ? e.stack : e}\n`);
    process.exit(core.EXIT.LOCAL_IO);
  }
  if (result.errors && result.errors.length) {
    for (const e of result.errors) process.stderr.write(`[fetch] ${e}\n`);
  }
  process.stdout.write(result.summary + '\n');
  process.exit(result.code);
}

if (require.main === module) main();

module.exports = { parseArgs, queueAndWait, writeRequest, cleanupRequest, readReceipt };
