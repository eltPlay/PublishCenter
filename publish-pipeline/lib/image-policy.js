'use strict';
/**
 * 配图审核 / 目标平台策略 / 视觉指纹（1124）。
 *
 * 数据源：
 *   - publish-pipeline/rules/image-policy.json：算法与企业的长期规则；
 *   - publish-pipeline/rules/image-review-baseline.json：上线时已有图片的迁移基线（不是新图白名单）；
 *   - 企业配图/<企业>/配图审核.json：逐图审核与适用范围，本文件可独立随素材包分发；
 *   - 企业配图/<企业>/配图视觉索引.json：dhash/sha256，只用于相似性判断，不证明内容合规。
 *
 * 新图默认 pending，不能自动入选；旧图只凭迁移基线保留 legacy_approved。
 * 示例企业F geo_media 是例外：历史基线不能代替隐晦审核，仍须命中审核记录或旧「隐晦可用」清单。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WS_ROOT = path.resolve(__dirname, '..', '..');
const RULES = path.join(WS_ROOT, 'publish-pipeline', 'rules');
const CONFIG_FILE = process.env.IMAGE_POLICY_CONFIG_FILE || path.join(RULES, 'image-policy.json');
const BASELINE_FILE = process.env.IMAGE_POLICY_BASELINE_FILE || path.join(RULES, 'image-review-baseline.json');
const REVIEW_FILE = '配图审核.json';
const VISUAL_FILE = '配图视觉索引.json';
const STRATEGY_FILE = '配图策略.json';

const _jsonCache = new Map();
function readJson(file, fallback) {
  try {
    const st = fs.statSync(file);
    const key = path.resolve(file);
    const stamp = st.mtimeMs + ':' + st.size;
    const hit = _jsonCache.get(key);
    if (hit && hit.stamp === stamp) return hit.value;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    _jsonCache.set(key, { stamp, value });
    return value;
  } catch (_) { return fallback; }
}
function clearCache() { _jsonCache.clear(); }
function baseName(name) { return path.basename(String(name || '')); }
function norm(v) { return String(v === undefined || v === null ? '' : v).trim(); }
function normList(v) {
  if (Array.isArray(v)) return v.map(norm).filter(Boolean);
  if (typeof v === 'string') return v.split(',').map(norm).filter(Boolean);
  return [];
}
function unique(a) { return [...new Set(a.filter(Boolean))]; }
function imageDir(enterprise) {
  if (!enterprise) return '';
  return require('../auth-manager/store').imageLibraryDir(enterprise) || '';
}
function loadConfig() {
  const j = readJson(CONFIG_FILE, null);
  return {
    _error: j ? '' : '配图策略缺失或 JSON 损坏：' + CONFIG_FILE,
    version: Number((j && j.version) || 1),
    review: (j && j.review) || {},
    similarity: (j && j.similarity) || {},
    enterprises: (j && j.enterprises) || {},
  };
}
function loadBaseline() {
  const j = readJson(BASELINE_FILE, {});
  return j.enterprises || {};
}
function baselineError() {
  return fs.existsSync(BASELINE_FILE) ? '' : '历史迁移基线缺失：' + BASELINE_FILE;
}
function loadLocal(enterprise, file) {
  const dir = imageDir(enterprise);
  return dir ? readJson(path.join(dir, file), {}) : {};
}
function loadReview(enterprise) {
  const file = path.join(imageDir(enterprise), REVIEW_FILE);
  const exists = fs.existsSync(file);
  const j = loadLocal(enterprise, REVIEW_FILE);
  if (exists && (!j || typeof j.images !== 'object' || !j.images)) return { version: 1, images: {}, _error: '审核文件 JSON 损坏或缺 images：' + file };
  return j && typeof j.images === 'object' && j.images ? j : { version: 1, images: {} };
}
function loadVisual(enterprise) {
  const file = path.join(imageDir(enterprise), VISUAL_FILE);
  const exists = fs.existsSync(file);
  const j = loadLocal(enterprise, VISUAL_FILE);
  if (exists && (!j || typeof j.images !== 'object' || !j.images)) return { version: 1, images: {}, _error: '视觉索引 JSON 损坏或缺 images：' + file };
  return j && typeof j.images === 'object' && j.images ? j : { version: 1, images: {} };
}
function loadStrategy(enterprise) {
  return loadLocal(enterprise, STRATEGY_FILE) || {};
}
function contextOf(opts) {
  const o = opts || {};
  const platform = norm(o.platform);
  const media = norm(o.media || o.mediaName || o.targetMedia);
  const target = norm(o.target) || (media || /^(geo|geo_media)$/i.test(platform) ? 'geo_media' : platform);
  return {
    platform,
    media,
    target,
    articleType: norm(o.articleType || o.topic),
    slot: norm(o.slot) || 'body',
  };
}
function enterprisePolicy(enterprise) {
  const cfg = loadConfig();
  const canonical = path.basename(imageDir(enterprise) || enterprise);
  const base = cfg.enterprises[enterprise] || cfg.enterprises[canonical] || null;
  const local = loadStrategy(enterprise);
  if (!base && !Object.keys(local).length && !cfg._error) return null;
  return { ...cfg, ...(base || {}), ...local, review: cfg.review, similarity: { ...cfg.similarity, ...(local.similarity || {}) } };
}
function targetPolicy(policy, target) {
  return policy && policy.targets && policy.targets[target] || {};
}
function mergeRule(a, b) {
  const out = { ...(a || {}) };
  for (const [k, v] of Object.entries(b || {})) {
    if (Array.isArray(v) || Array.isArray(out[k])) out[k] = unique(normList(out[k]).concat(normList(v)));
    else if (typeof v === 'boolean') out[k] = !!(out[k] || v);
    else if (v && typeof v === 'object' && out[k] && typeof out[k] === 'object') out[k] = { ...out[k], ...v };
    else out[k] = v;
  }
  return out;
}
function ruleFor(enterprise, opts) {
  const p = enterprisePolicy(enterprise);
  if (!p) return {};
  const ctx = contextOf(opts);
  let rule = targetPolicy(p, ctx.target).rule || {};
  rule = mergeRule(rule, (p.platformRules || {})[ctx.platform]);
  rule = mergeRule(rule, (p.mediaRules || {})[ctx.media]);
  return rule;
}
function matchOne(value, ctx, kind) {
  const v = norm(value);
  if (!v || v === '*') return true;
  if (kind === 'media') return v.toLocaleLowerCase() === ctx.media.toLocaleLowerCase();
  if (kind === 'articleTypes') return v === ctx.articleType;
  if (kind === 'slots') return v === ctx.slot || (v === 'body' && /^body\d*$/.test(ctx.slot));
  return v === ctx.platform || v === ctx.target;
}
function matchList(list, ctx, kind) {
  const a = normList(list);
  return !a.length || a.some((v) => matchOne(v, ctx, kind));
}
function scopeVerdict(rec, ctx) {
  const r = rec || {};
  for (const [key, kind] of [['blocked_platforms', 'platforms'], ['blocked_media', 'media'],
    ['blocked_article_types', 'articleTypes'], ['blocked_slots', 'slots']]) {
    if (normList(r[key]).length && matchList(r[key], ctx, kind)) {
      return { ok: false, code: 'TARGET_BLOCKED', reason: `${key} 命中当前目标` };
    }
  }
  for (const [key, kind] of [['platforms', 'platforms'], ['media', 'media'],
    ['article_types', 'articleTypes'], ['slots', 'slots']]) {
    if (!matchList(r[key], ctx, kind)) {
      return { ok: false, code: 'OUT_OF_SCOPE', reason: `审核范围 ${key} 不含当前目标` };
    }
  }
  return { ok: true, code: '', reason: '' };
}
function hiddenVerdict(table, name) {
  const raw = table && table.raw || {};
  const media = raw['媒体稿配图'] || {};
  const base = baseName(name);
  if (normList(media['禁用']).includes(base)) return { status: 'blocked', source: '媒体稿配图.禁用' };
  if (normList(media['隐晦可用']).includes(base)) return { status: 'approved', source: '媒体稿配图.隐晦可用' };
  return null;
}
function baselineNames(enterprise) {
  const all = loadBaseline();
  const canonical = path.basename(imageDir(enterprise) || enterprise);
  return unique(normList(all[enterprise]).concat(normList(all[canonical])));
}
function reviewFor(enterprise, name, rec, opts, table) {
  const base = baseName(name);
  const original = rec || {};
  const reviewDoc = loadReview(enterprise);
  const local = reviewDoc.images[base] || {};
  const merged = { ...original, ...local };
  const policy = enterprisePolicy(enterprise);
  const ctx = contextOf(opts);
  const targetCfg = targetPolicy(policy, ctx.target);
  const hidden = hiddenVerdict(table, base);
  let status = '';
  let source = '';
  // 禁用与待复核是安全态，不能被旧的“通过过”记录冲掉。
  if (original.banned || original.review_status === 'blocked' || local.status === 'blocked') {
    status = 'blocked'; source = local.status === 'blocked' ? REVIEW_FILE : '配图标签.json';
  } else if (reviewDoc._error) {
    status = 'needs_review'; source = reviewDoc._error;
  } else if (local.status === 'needs_review' || original.review_status === 'needs_review') {
    status = 'needs_review'; source = local.status ? REVIEW_FILE : '配图标签.json';
  } else if (ctx.target === 'geo_media' && hidden && hidden.status === 'blocked') {
    status = 'blocked'; source = hidden.source;
  } else if (local.status) {
    status = local.status; source = REVIEW_FILE;
  } else if (original.review_status) {
    status = original.review_status; source = '配图标签.json';
  } else if (ctx.target === 'geo_media' && hidden) {
    status = hidden.status; source = hidden.source;
  } else if (policy && policy._error) {
    status = 'needs_review'; source = policy._error;
  } else if (targetCfg.legacyMode === 'hidden_list') {
    status = 'pending'; source = '未做媒体隐晦审核';
  } else if (!policy) {
    status = 'legacy_approved'; source = '未启用审核策略的兼容企业';
  } else if (policy.baseline && baselineError()) {
    status = 'needs_review'; source = baselineError();
  } else if (baselineNames(enterprise).includes(base)) {
    status = (policy.review || {}).legacyStatus || 'legacy_approved'; source = 'image-review-baseline.json';
  } else {
    status = (policy.review || {}).defaultStatus || 'pending'; source = '不在历史迁移基线';
  }
  const scope = scopeVerdict(merged, ctx);
  const rule = ruleFor(enterprise, ctx);
  const globalReview = (policy && policy.review) || loadConfig().review;
  const autoStatuses = normList(rule.autoPickStatuses).length ? normList(rule.autoPickStatuses)
    : normList(globalReview.autoPickStatuses).length ? normList(globalReview.autoPickStatuses) : ['approved', 'legacy_approved'];
  const visualError = visualFor(enterprise, base, merged).error || '';
  const auto = autoStatuses.includes(status) && scope.ok && !visualError;
  return {
    name: base, status, source, auto, scope, record: merged, local, visualError,
    reviewer: norm(merged.reviewer), reviewedAt: norm(merged.reviewed_at || merged.reviewedAt),
    note: norm(merged.note), context: ctx, rule,
  };
}
function manualIssue(review) {
  const r = review || {};
  const cfg = loadConfig().review;
  if (r.visualError) return { severity: 'error', code: 'IMAGE_BROKEN', msg: `${r.name}：图片无法解码，先修复原图（${r.visualError}）` };
  if (r.status === 'blocked' || r.status === 'needs_review' || (r.scope && r.scope.code === 'TARGET_BLOCKED')) {
    return { severity: 'error', code: r.status === 'needs_review' ? 'IMAGE_NEEDS_REVIEW' : 'IMAGE_REVIEW_BLOCKED',
      msg: `${r.name}：${r.status}（${r.source}），当前目标不可使用` };
  }
  if (!r.auto) {
    const mode = r.rule.manualPending || cfg.manualPending || 'warn';
    return { severity: mode === 'error' ? 'error' : 'warn', code: r.scope && !r.scope.ok ? 'IMAGE_OUT_OF_SCOPE' : 'IMAGE_REVIEW_PENDING',
      msg: `${r.name}：${r.status}（${r.source}）；${r.scope && r.scope.reason || '未获当前目标自动选图资格'}，人工使用须复核` };
  }
  return null;
}
function visualFor(enterprise, name, rec) {
  const base = baseName(name);
  const visualDoc = loadVisual(enterprise);
  const local = visualDoc.images[base] || {};
  const error = (visualDoc.errors || []).find((x) => baseName(x.image) === base);
  return { ...((rec && rec.visual) || {}), ...local,
    dhash: norm(local.dhash || (rec && rec.dhash)),
    sha256: norm(local.sha256 || (rec && rec.sha256)),
    error: visualDoc._error || (error ? error.error : '') };
}
function hamming(a, b) {
  const x = norm(a).toLowerCase(), y = norm(b).toLowerCase();
  if (!/^[0-9a-f]+$/i.test(x) || !/^[0-9a-f]+$/i.test(y) || x.length !== y.length) return null;
  let n = 0;
  for (let i = 0; i < x.length; i++) {
    let v = parseInt(x[i], 16) ^ parseInt(y[i], 16);
    while (v) { n += v & 1; v >>= 1; }
  }
  return n;
}
function similarPairs(names, enterprise, opts) {
  const maxDistance = Number((opts && opts.maxDistance) || loadConfig().similarity.maxDistance || 9);
  const rows = normList(names).map(baseName);
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = visualFor(enterprise, rows[i]);
      const b = visualFor(enterprise, rows[j]);
      if (a.sha256 && b.sha256 && a.sha256 === b.sha256) {
        out.push({ a: rows[i], b: rows[j], distance: 0, exact: true });
        continue;
      }
      const d = hamming(a.dhash, b.dhash);
      if (d !== null && d <= maxDistance) out.push({ a: rows[i], b: rows[j], distance: d, exact: false });
    }
  }
  return out;
}
function visualClusterMap(names, enterprise) {
  const rows = unique(normList(names).map(baseName));
  const parent = new Map(rows.map((n) => [n, n]));
  const find = (n) => { let r = n; while (parent.get(r) !== r) r = parent.get(r); parent.set(n, r); return r; };
  for (const p of similarPairs(rows, enterprise)) {
    const a = find(p.a), b = find(p.b);
    if (a !== b) parent.set(b, a);
  }
  const out = {};
  for (const n of rows) out[n] = find(n);
  return out;
}
function fingerprint(enterprise) {
  const cfg = readJson(CONFIG_FILE, {});
  const review = loadReview(enterprise);
  const strategy = loadStrategy(enterprise);
  return crypto.createHash('sha256').update(JSON.stringify({
    cfg, baseline: readJson(BASELINE_FILE, {}), review, strategy, visual: loadVisual(enterprise),
  })).digest('hex').slice(0, 16);
}
module.exports = {
  WS_ROOT, CONFIG_FILE, BASELINE_FILE, REVIEW_FILE, VISUAL_FILE, STRATEGY_FILE,
  readJson, baseName, normList, imageDir, loadConfig, loadBaseline, loadReview, loadVisual,
  loadStrategy, contextOf, enterprisePolicy, ruleFor, mergeRule, baselineNames, baselineError, reviewFor, manualIssue, scopeVerdict, clearCache,
  visualFor, hamming, similarPairs, visualClusterMap, fingerprint,
};
