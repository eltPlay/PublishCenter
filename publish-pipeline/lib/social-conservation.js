'use strict';
// social-conservation.js —— 社媒发布「守恒门」判据（1211 立，看板侧唯一实现）。
//
// 背景：客户机远程实例（示例企业D）回传的 delivery report 汇总层常带噪声——
//   planned=38 / done=38 / failed=1 / missing=6（38+1+6=45>38，违反守恒）。
//   failed/missing 与 done 是同一批条目 ID 对不上的重复计数，照抄会把"全发完"误报成「待补 37/38 失败1」。
//   09:50 的中间态快照进一步放大（示例企业D机 15:01 还在跑）。
//
// 口径（与 Python 工具脚本/daily_ledger_digest.py 的 social_gaps 守恒门逐字同源，各语言一份）：
//   - 「字段打架」＝ failed+missing>0 且 done+failed+missing>planned。
//   - done>planned 但 failed/missing=0 是正常补发，不触发（示例企业E 21/15）。
//   - 触发时：汇总层 missing 不采信；以客户机逐平台 done/failed 合计为准，
//     failed=逐平台真失败（如示例企业D 09:24 知乎 blocked 那条，不可抹）、
//     missing=max(0,planned-done-failed)，并在明细里留痕。
//   - 逐平台也没发完（done 合计<planned）时仍判缺口，不放过。
//
// 纯函数、无 IO；夹具＝test_social_conservation.js（含变异证明能红）。

function applyConservation(social) {
  const s = social || {};
  const planned = Number(s.planned);
  if (!Number.isFinite(planned)) return null; // 没有计划数的客户不判缺口
  let done = Number(s.done) || 0;
  const failedTotal = Number(s.failedTotal != null ? s.failedTotal : s.failed) || 0;
  let failed = Number(s.planFailed != null ? s.planFailed : s.failed) || 0;
  const rawMissing = Number(s.missing) || 0;
  const noLink = Number(s.noLink) || 0;
  const byp = s.byPlatform || {};
  const platDone = Object.values(byp).reduce((a, v) => a + (Number(v && v.done) || 0), 0);

  // 1211：失败分「计划内」和「计划外」。done 已把计划名额填满时，多出来的失败
  // （示例企业D 38/38 + 1 条知乎 blocked）只是计划外尝试，不能把完成率拉回 37/38。
  const clampPlanFailed = () => Math.min(failedTotal, Math.max(0, planned - done));
  if (s.planFailed == null) failed = clampPlanFailed();

  const hasNoise = (failedTotal + rawMissing) > 0;
  const clashed = hasNoise && (done + failedTotal + rawMissing) > planned;
  let note = '';
  if (clashed && platDone) {
    note = '（1211 守恒门：汇总层 missing 与 done 打架判噪声；以客户机逐平台 done/failed 回传为准重算未跑）';
    done = platDone;
    // 计划内失败优先用账本显式给的 planFailed；旧数据没有该字段时按「未填满的计划名额」封顶。
    failed = s.planFailed == null ? clampPlanFailed() : Math.min(failed, Math.max(0, planned - done));
  }
  const finalMissing = note ? Math.max(0, planned - done - failed) : rawMissing;
  const finalFailed = failed;
  const inPlan = Math.max(0, planned - finalMissing - finalFailed);
  const gap = finalMissing + finalFailed + noLink;
  return { planned, done, failed: finalFailed, extraFailed: Math.max(0, failedTotal - finalFailed), failedTotal, missing: finalMissing, noLink, inPlan, gap, note };
}

module.exports = { applyConservation };
