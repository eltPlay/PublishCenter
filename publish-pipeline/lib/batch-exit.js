// lib/batch-exit.js —— 班次外壳的退出码判定（1102 P0）。
//
// 为什么单独成模块：这两处判定原先埋在脚本中段，只能「整条线跑一次真发布」才能验，
// 于是两个静默失效都没有任何测试钉住：
//   · run-shunqi-account：spawnSync 超时 → status=null → `status || 0` 当成功；
//   · sq_daily_run：台账自查失败只写日志 → preflight 读到误记 complete 就 STOP → 退 0。
// 抽成纯函数后，夹具可以直接把每个分支逼出来（test-batch-exit.js）。
'use strict';

// spawnSync 的结果 → 给上层的退出码。
// status=null 表示进程没有正常退出（超时被杀 / exe 起不来），必须判失败。
function childExitCode(r) {
  if (r && Number.isInteger(r.status)) return r.status;
  return r && r.error ? 4 : 1;   // 4=超时/起不来，任务书据此区分「没发」与「发一半」
}

// 顺企哨的决策：先看台账自查，再看 preflight。
// 旧实现只看 preflight —— 自查失败后 preflight 读到被误记的 complete 就 STOP，
// 外壳退 0 ⇒ 每个哨都报「成功」，当天永远不再排产（1102 卡在 117/310 同构）。
function sentinelDecision(rlStatus, preflightStatus) {
  if (rlStatus !== null && rlStatus !== undefined && rlStatus !== 0) {
    return { action: 'abort', reason: 'ledger-selfcheck', exit: 3 };
  }
  if (preflightStatus === 1) return { action: 'stop', reason: 'preflight-stop', exit: 0 };
  if (preflightStatus !== 0) return { action: 'abort', reason: 'preflight-error', exit: 3 };
  return { action: 'run', reason: 'ok', exit: null };
}

module.exports = { childExitCode, sentinelDecision };
