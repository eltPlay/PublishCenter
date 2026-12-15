#!/usr/bin/env node
// sq_free_pool_probe.js —— 免费模型池的健康探针（1105 立，配合 cron/sq-free-pool.json）。
//
// 为什么要它：opencode 的免费档会「悄悄停」——要么被账号级限额挡住（provider.free-limit），
// 要么新版 CLI 里已经不在目录（Model unavailable）。failover 靠冷却期绕过，但「到底是停了还是
// 临时限流」只有真跑一次才知道。本脚本逐个模型发一句最小请求，把结论写进
// 临时文件/sq-free-pool-state.json，供巡检与人工判断（不改池配置，配置只有一处正本）。
//
// 结论分四类：
//   ok           正常出字
//   limit        被限额挡住（日志里出现 provider.free-limit / quota / rate-limit / 429）
//   unavailable  当前 CLI 目录里没有这个模型（Model unavailable / no-route）
//   error        其他错误（把首行原文带出来）
//
// ⚠ 必须以「跑班的那个用户」执行（计划任务 Administrator）：opencode 凭据按用户分库，
//   meshc 通道是 SYSTEM 身份，在那里探会得到全部 unavailable 的假结论。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\sq_free_pool_probe.js
//   ... --model opencode/glm-5.3-flash-free     只探一个
//   ... --timeout 90                            单个模型超时秒数（默认 75）
//   ... --only-enabled                          只探 enabled=true 的
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const POOL = path.join(ROOT, 'publish-pipeline', 'cron', 'sq-free-pool.json');
const OUT = path.join(ROOT, '临时文件', 'sq-free-pool-state.json');
const CLI = path.join(ROOT, 'tools', 'opencode', 'opencode.exe');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
}
const TIMEOUT = Number(arg('--timeout', 75)) * 1000;
const ONLY = arg('--model', null);
const ONLY_ENABLED = process.argv.includes('--only-enabled');

function classify(text) {
  if (/Model unavailable|no-route|ProviderModelNotFound/i.test(text)) return 'unavailable';
  // 两类形态都要认：--format json 的错事件（带 "type":"error" 前缀）与纯文本报错（v2.2.5 run 默认输出
  // "Error: Free usage limit reached ..."，没有 JSON 外壳）。旧正则把 Free usage limit 绑在 JSON 前缀里，
  // 纯文本下永远匹配不到 → 1105 示例企业A升级后实测误报成 error。
  if (/"type":"error"[\s\S]{0,400}?provider\.(free-limit|quota|rate-limit|budget)/i.test(text)) return 'limit';
  if (/usage limit|FreeUsageLimit|overloaded|too many requests|\b429\b/i.test(text)) return 'limit';
  if (/\bOK\b/.test(text)) return 'ok';
  const m = text.match(/"message":"([^"]{0,160})"/);
  return 'error' + (m ? ':' + m[1] : '');
}

const pool = JSON.parse(fs.readFileSync(POOL, 'utf8'));
let models = (pool.models || []).slice();
if (ONLY_ENABLED) models = models.filter(m => m.enabled);
if (ONLY) models = models.filter(m => m.id === ONLY);
if (!models.length) { console.log('NO_MODELS'); process.exit(2); }

const prev = (() => { try { return JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { return {}; } })();
const state = { schema: 1, probedAt: new Date().toISOString(), cli: null, models: Object.assign({}, prev.models || {}) };
try {
  const v = spawnSync(CLI, ['--version'], { encoding: 'utf8', timeout: 20000 });
  state.cli = String(v.stdout || '').trim().split(/\r?\n/).pop();
} catch (e) { state.cli = 'unknown'; }

console.log('CLI=' + state.cli + ' probing=' + models.length);
for (const m of models) {
  const t0 = Date.now();
  const r = spawnSync(CLI, ['run', '--model', m.id, 'reply with the single word OK'], {
    cwd: ROOT, encoding: 'utf8', timeout: TIMEOUT,
    env: Object.assign({}, process.env),
  });
  const txt = String(r.stdout || '') + '\n' + String(r.stderr || '');
  const verdict = classify(txt);
  state.models[m.id] = {
    status: verdict.startsWith('ok') ? 'ok' : (verdict === 'limit' ? 'limit' : (verdict === 'unavailable' ? 'unavailable' : 'error')),
    detail: verdict.startsWith('ok') ? '' : verdict.slice(0, 200),
    ms: Date.now() - t0,
    probedAt: state.probedAt,
    enabled: !!m.enabled,
  };
  console.log('PROBE ' + m.id + ' => ' + state.models[m.id].status + (state.models[m.id].detail ? ' :: ' + state.models[m.id].detail : ''));
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(state, null, 1), 'utf8');
const okCount = Object.values(state.models).filter(x => x.status === 'ok').length;
console.log('SUMMARY ok=' + okCount + '/' + Object.keys(state.models).length + ' OUT=' + OUT);
