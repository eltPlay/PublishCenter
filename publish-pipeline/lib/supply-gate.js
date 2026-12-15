// supply-gate.js -- 存量改写供给侧门禁（1105 立，顺企班首创；所有企业/平台的创作流程可复用）。
//
// 判据（用户 1105 问定）：存量池可用 ≥ 当日目标 ⇒ 本班只改写、禁止新写（省 token）；
// 池不足 ⇒ 改写优先、新写只补角度缺口。改写成本约新写 1/4，且改写不消耗池子（原稿留索引）。
//
// 复用方式（新流程接入三步）：
//   1) 用 publish-pipeline/scripts/sq-pool-index.js 建池索引（已全企业通用，frontmatter enterprise 分桶）；
//   2) 本模块 decide({poolIndexPath, targetJsonPath, indexScriptPath, target?, enterprise?, forceNewWrite?})
//      拿到 {mode:'rewrite-only'|'rewrite-first'|'unknown', usable, target, line}；
//      enterprise 给了＝只数该企业的存量，不给＝数全池（一池多账号的班次用后者）；
//      1202 起目标 JSON 可带 poolIndex/indexEnterprise（各机器独立池），优先于默认聚合池。
//   3) 把 line 注进该流程给创作模型的指针/任务书前缀。
// 破格：目标 JSON 加 "forceNewWrite": true（或调用方传 forceNewWrite:true）⇒ 回到「改写优先」档，用于换主题回血。
//
// 为什么独立成库：1105 前规则只写在任务书 §2c，靠 agent 自觉——当天 round1 在规则已写明时 50 篇全 new。
// 门禁行是每班重算的硬数字，注入指针第一视觉位；各流程共用一份判据，避免一处改一处漏。

'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_POOL = path.join(ROOT, '临时文件', 'sq-pool-index.json');
const DEFAULT_TARGET = 310;

function loadTarget(targetJsonPath) {
  try {
    const j = JSON.parse(fs.readFileSync(targetJsonPath, 'utf8'));
    const sum = Object.values(j.accounts || {})
      .reduce((a, x) => a + ((x.product || 0) + (x.news || 0)), 0);
    return sum || DEFAULT_TARGET;
  } catch (_) { return DEFAULT_TARGET; }
}

// 目标 JSON 里还可以带这些可选键（各企业流程共用同一套判据）：
//   "enterprise": "示例企业D"  ⇒ 只数该企业的存量（不给＝数全池，示例企业A一池多账号就是这种）
//   "forceNewWrite": true     ⇒ 破格回「改写优先」，用于换主题/回血
//   "poolIndex": "临时文件/pools/sq-pool-示例企业D.json" ⇒ 本企业独立池（1202 分池）
//   "indexEnterprise": "示例企业A" ⇒ 池过期重算时按主企业过滤（示例企业A系带账号位）
function readConfig(targetJsonPath) {
  const cfg = { target: DEFAULT_TARGET, enterprise: '', forceNewWrite: false, rewriteShare: 0, poolIndex: '', indexEnterprise: '' };
  try {
    const j = JSON.parse(fs.readFileSync(targetJsonPath, 'utf8'));
    const sum = Object.values(j.accounts || {})
      .reduce((a, x) => a + ((x.product || 0) + (x.news || 0)), 0);
    if (sum) cfg.target = sum;
    if (j.enterprise) cfg.enterprise = String(j.enterprise);
    if (j.poolIndex) cfg.poolIndex = String(j.poolIndex);
    if (j.indexEnterprise) cfg.indexEnterprise = String(j.indexEnterprise);
    cfg.forceNewWrite = !!j.forceNewWrite;
    if (j.rewriteShare !== undefined) cfg.rewriteShare = Number(j.rewriteShare) || 0;
  } catch (_) { /* 读不到就用默认：宁可退化成「改写优先」，不要把班卡死 */ }
  return cfg;
}

function loadUsable(poolIndexPath, maxAgeMs) {
  let stale = true;
  if (fs.existsSync(poolIndexPath)) {
    stale = (Date.now() - fs.statSync(poolIndexPath).mtimeMs) > (maxAgeMs || 6 * 3600e3);
  }
  return { stale };
}

// opts: { poolIndexPath, targetJsonPath, indexScriptPath, indexArgs, forceNewWrite, target, enterprise }
// enterprise 给了就只数该企业的存量（按索引 byEnt 取）；不给则看目标 JSON 的 enterprise，再不给才数全池。
// indexArgs 透传给索引脚本（示例企业D存量在几十天前，要 --days-back 120）。
// 返回 { mode, usable, target, line }；读不到池时 usable=null（调用方应降级为不注门禁）。
function decide(opts) {
  const cfg = readConfig(opts.targetJsonPath || '');
  const target = opts.target || cfg.target;
  const enterprise = opts.enterprise || cfg.enterprise;
  const forceNewWrite = opts.forceNewWrite === undefined ? cfg.forceNewWrite : !!opts.forceNewWrite;
  let usable = null;
  try {
    const poolRaw = opts.poolIndexPath || cfg.poolIndex || DEFAULT_POOL;
    const idxPath = path.isAbsolute(poolRaw) ? poolRaw : path.join(ROOT, poolRaw);
    const idxScript = opts.indexScriptPath;
    const idxEnterprise = cfg.indexEnterprise || enterprise;
    let stale = true;
    if (fs.existsSync(idxPath)) stale = (Date.now() - fs.statSync(idxPath).mtimeMs) > 6 * 3600e3;
    if (stale && idxScript && fs.existsSync(idxScript)) {
      const args = [idxScript].concat(Array.isArray(opts.indexArgs) ? opts.indexArgs : []);
      if (cfg.poolIndex && !args.includes('--out')) args.push('--out', cfg.poolIndex);
      if (idxEnterprise && !args.includes('--enterprise')) args.push('--enterprise', idxEnterprise);
      require('child_process').spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });
    }
    const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    const byEnt = idx.byEnt || {};
    usable = enterprise
      ? (Number(byEnt[enterprise]) || 0)
      : Object.values(byEnt).reduce((a, b) => a + (Number(b) || 0), 0);
  } catch (_) { usable = null; }

  if (usable === null) {
    return { mode: 'unknown', usable, target, line: '' };
  }
  if (forceNewWrite) {
    return {
      mode: 'rewrite-first', usable, target,
      line: `【供给侧门禁 1105·破格】forceNewWrite 已置：存量池可用 ${usable} 篇、目标 ${target} 篇，但本班按换主题/回血处理——改写优先，新写放开。`,
    };
  }
  // 配额头（rewriteShare 0~1）：只要求「至少有 M 篇改写」，其余照常新写。
  // 用于示例企业B这类「媒体查重敏感、不能整班重发旧稿」的流程；顺企/示例企业D不配这个键，行为不变。
  const share = Number(cfg.rewriteShare);
  if (share > 0 && share < 1) {
    const quota = Math.min(usable, Math.max(1, Math.ceil(target * share)));
    if (usable > 0) {
      const pct = Math.round(share * 100);
      return {
        mode: 'rewrite-quota', usable, target,
        line: `【供给侧门禁 1105·配额】存量池可用 ${usable} 篇、当日目标 ${target} 篇：本班至少 ${quota} 篇用存量改写（配额 ${pct}%），其余 ${target - quota} 篇按原流程新写；改写稿只换标题与首段、正文与事实保留，并照常过本平台门禁与查重。`,
      };
    }
  }
  if (usable >= target) {
    return {
      mode: 'rewrite-only', usable, target,
      line: `【供给侧门禁 1105】存量池可用 ${usable} 篇 ≥ 当日目标 ${target} 篇：本班只许存量轻改写、禁止新写；标题/角度撞门时换角度改同批原稿，不得为新角度破例新写；改写稿按 §2c 口径占各账号目标 100%。`,
    };
  }
  return {
    mode: 'rewrite-first', usable, target,
    line: `【供给侧门禁 1105】存量池可用 ${usable} 篇 < 当日目标 ${target} 篇：改写优先排满各账号目标，新写只补池子没覆盖的角度缺口（§2c）。`,
  };
}

module.exports = { decide, loadTarget, readConfig };
