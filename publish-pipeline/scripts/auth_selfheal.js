#!/usr/bin/env node
/**
 * scripts/auth_selfheal.js —— 手动/巡检用入口：把「判未授权」的平台先自愈一遍。
 *
 * 逻辑本体在 lib/auth-selfheal.js（排期脚本也走那里），这里只做参数解析与输出。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\auth_selfheal.js --enterprise 示例企业E --platforms sohu,baijiahao
 *     ⚠ --platforms 是**必填**的。1130 第一版让它不给就自动取 auth-state 里所有「未授权」平台，
 *       结果对着一个企业的 10 个僵尸平台各开了一次授权窗——auth-state 是全平台账本，
 *       不是「本企业今天在用的平台」，拿它当清单等于把自愈变成开窗机器。
 *       不给 --platforms 时本脚本只**列出**候选（装一下 `--list`），不动手。
 *   ... --list                           只列 auth-state 里判未授权的平台，不治
 *   ... --no-window                      只做无头静默检测，不开授权窗
 *   ... --force                          忽略 30 分钟冷却
 *   ... --json                           只打印结果 JSON（进度日志一律走 stderr）
 *
 * 退出码：0＝已全部可用（含本来就可用）；1＝仍有平台未恢复；2＝授权中心不可用；
 *         3＝参数不完整（没给 --platforms）。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const { selfHeal, summarize } = require(path.join(ROOT, 'publish-pipeline', 'lib', 'auth-selfheal.js'));

function argvFlag(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0;
}
function argvVal(argv, name, dflt = '') {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
}

/** 与 example_e_selfmedia_plan.js::readAuth 同一条判据：status=authorized 且到期日未过。 */
function detectUnauthorized(enterprise) {
  const p = path.join(ROOT, 'publish-pipeline', 'auth-manager', 'auth-state', `${enterprise}.json`);
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(p, 'utf8')) || {}; } catch (_) { return []; }
  const now = Date.now();
  const out = [];
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('_')) continue;                     // _sessionProbe 等内部键
    const ok = v && v.status === 'authorized' && !(v.sessionExpiresAt && v.sessionExpiresAt < now);
    if (!ok) out.push(k);
  }
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  const enterprise = argvVal(argv, '--enterprise');
  const json = argvFlag(argv, '--json');
  if (!enterprise) {
    console.error('用法：--enterprise <企业全名> [--platforms a,b] [--no-window] [--force] [--json]');
    return 2;
  }
  const explicit = argvVal(argv, '--platforms');
  const detected = detectUnauthorized(enterprise);
  const log = (m) => process.stderr.write(m + '\n');

  // 没给 --platforms：只列候选，绝不动手（1130 事故：自动探测把 10 个僵尸平台各开了一次窗）
  if (!explicit) {
    log(`ℹ ${enterprise} auth-state 里判未授权的平台：${detected.length ? detected.join(', ') : '无'}`);
    log('  --platforms 必填：请只点名本企业当天真正在用的平台（auth-state 是全平台账本，不是今日清单）');
    return 3;
  }
  const platforms = explicit.split(',').map((s) => s.trim()).filter(Boolean);

  if (!platforms.length) {
    if (json) process.stdout.write(JSON.stringify({ ok: true, enterprise, healed: [], failed: [], skipped: [], reason: '未指定平台' }, null, 2) + '\n');
    else log(`✅ ${enterprise}：未指定平台，无操作`);
    return 0;
  }

  log(`🔧 ${enterprise} 待自愈：${platforms.join(', ')}`);
  const res = await selfHeal({
    enterprise,
    platforms,
    log,
    allowWindow: !argvFlag(argv, '--no-window'),
    force: argvFlag(argv, '--force'),
    port: Number(argvVal(argv, '--port')) || undefined,
  });

  if (json) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  else {
    // 前缀按「真结果」给，别把「本来就已授权」这种良性跳过标成 ❌（第一版就这么误报的）
    const mark = res.unreachable ? '⚠' : res.failed.length ? '❌' : res.healed.length ? '✅' : 'ℹ';
    log(`${mark} ${summarize(res)}`);
  }

  if (res.unreachable) return 2;
  // 退出码只看「真没治好」。skipped 里混着「本来就已授权」「客户机承接」「冷却中」这类良性跳过，
  // 把它们判成失败会让调用方天天误报（1130 第一版本 CLI 就这么定的，写测试时才发现）。
  return res.failed.length ? 1 : 0;
}

if (require.main === module) {
  main().then((c) => { process.exitCode = c; }, (e) => { console.error('ERROR: ' + e.message); process.exitCode = 2; });
}

module.exports = { detectUnauthorized };
