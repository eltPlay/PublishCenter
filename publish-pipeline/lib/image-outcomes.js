'use strict';
/** 图片级发布结果台账与谨慎归因（1124）。
 * 通过只记当前媒体/账号的一次观察；泛化拒稿绝不自动怪图片。
 * 只有明确、非多原因模板化的图片驳回，才生成 needs_review 动作，且须调用方显式选择应用。
 */
const fs = require('fs');
const path = require('path');

function safeSeg(v) { return String(v || '未知企业').trim().replace(/[\\/:*?"<>|\s]+/g, '_') || '未知企业'; }
function base(v) { return path.basename(String(v || '')); }
function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}
function isReject(t) { return String(t.statusText || '') === '已拒稿' || Number(t.status) === 6; }
function isPass(t) { return String(t.statusText || '') === '已发布' || String(t.statusText || '') === '发布中'; }
function reasonText(t) {
  return ['rejectReason', 'reason', 'failReason', 'auditReason', 'reviewReason', 'remark', 'adminRemark', 'message']
    .map((k) => String(t[k] || '').trim()).filter(Boolean).join('；');
}
function attribution(t) {
  if (isPass(t)) return { kind: 'observed_pass', scope: 'current_media_only', imageCaused: false };
  if (!isReject(t)) return { kind: 'pending', scope: 'none', imageCaused: false };
  const reason = reasonText(t);
  const imageHit = /图片|配图|封面|图床|水印|二维码/.test(reason);
  if (!imageHit) return { kind: 'not_attributed', scope: 'none', imageCaused: false, reason };
  // 示例企业D搜狐实测过“标题/正文/软文/图片/尾部五条每篇全列”的模板，不能拿来训练图片黑名单。
  const categories = ['标题', '正文', '联系方式', '软文', '图片', '配图', '尾部', '推广', '营销', '低质']
    .filter((x) => reason.includes(x));
  if (categories.length >= 3 || /模板|等多项|多项违规|包括但不限于/.test(reason)) {
    return { kind: 'ambiguous', scope: 'none', imageCaused: false, reason };
  }
  return { kind: 'explicit_image_reject', scope: 'current_media_only', imageCaused: true, reason };
}
function imagesFromPayload(item) {
  const j = item || {};
  if (Array.isArray(j.imageEvidence) && j.imageEvidence.length) return j.imageEvidence.map((x) => ({
    source: x.source || x.sourceImage || '', copied: x.copied || '', sha256: x.sha256 || '', dhash: x.dhash || '',
  }));
  if (Array.isArray(j.sourceImages) && j.sourceImages.length) return j.sourceImages.map((x, i) => ({
    source: x, copied: (j.images || [])[i] || '', sha256: '', dhash: '',
  }));
  return (j.images || []).map((x) => ({ source: '', copied: x, sha256: '', dhash: '' }));
}
function buildRecords(opts) {
  const o = opts || {};
  return (o.tasks || []).map((t) => {
    const payload = (o.byTitle || {})[t.title] || {};
    const attr = attribution(t);
    const images = imagesFromPayload(payload);
    const evidenceStatus = images.length
      ? (images.some((x) => x.source) ? 'present' : 'legacy_copied_only')
      : (payload.title ? 'zero_images' : 'missing');
    const eventId = [t.taskId || t.id || t.orderId || '', t.statusText || t.status || '', t.resultUrl || ''].join('|');
    return {
      eventId, recordedAt: new Date().toISOString(), date: o.date, enterprise: o.enterprise,
      taskId: t.taskId || t.id || null, orderId: t.orderId || t.taskNo || '', articleId: payload.backendId || null,
      title: t.title || '', media: t.mediaName || t.resourceName || '', platform: 'geo_media',
      status: t.statusText || t.status || '', resultUrl: t.resultUrl || '',
      articleType: payload.topic || payload.articleType || '', policyVersion: payload.policyVersion || '',
      images, imageEvidence: evidenceStatus,
      attribution: attr.kind, attributionScope: attr.scope, rejectReason: attr.reason || '',
    };
  });
}
function writeOutcomeLedger(opts) {
  const records = buildRecords(opts);
  const file = opts.outFile || path.join(opts.root, '产物库', '文档', '配图发布结果',
    safeSeg(opts.enterprise) + '-' + String(opts.date || '').slice(0, 7).replace('-', '') + '.jsonl');
  const old = [];
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { old.push(JSON.parse(line)); } catch (_) { /* 保留坏行会丢证据，直接拒绝 */ throw new Error('配图结果台账含坏 JSON 行：' + file); }
    }
  }
  const map = new Map(old.map((r) => [r.eventId, r]));
  for (const r of records) map.set(r.eventId, r);
  atomicWrite(file, [...map.values()].map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { file, records, reviewActions: reviewActions(records) };
}
function reviewActions(records) {
  const out = [];
  for (const r of records || []) {
    if (r.attribution !== 'explicit_image_reject') continue;
    for (const img of r.images || []) {
      if (!img.source) continue;
      out.push({ enterprise: r.enterprise, image: base(img.source), sha256: img.sha256 || '', status: 'needs_review',
        media: r.media, platform: 'geo_media', reason: r.rejectReason, taskId: r.taskId, title: r.title });
    }
  }
  return out;
}
function applyReviewActions(actions, opts) {
  const byEnt = {};
  for (const a of actions || []) (byEnt[a.enterprise] = byEnt[a.enterprise] || []).push(a);
  const files = [];
  for (const [ent, rows] of Object.entries(byEnt)) {
    const dir = require('../auth-manager/store').imageLibraryDir(ent);
    if (!dir) throw new Error('图片复核动作找不到企业图库：' + ent);
    const file = path.join(dir, '配图审核.json');
    const doc = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: 1, images: {} };
    if (!doc || typeof doc.images !== 'object' || !doc.images) throw new Error('审核文件缺 images，拒绝覆盖：' + file);
    for (const a of rows) {
      const old = doc.images[a.image] || {};
      // 内容已换但文件名没换时，旧驳回不能误伤新图。
      if (a.sha256 && old.sha256 && old.sha256 !== a.sha256) continue;
      doc.images[a.image] = { ...old, status: 'needs_review', reviewer: 'machine:explicit-image-reject',
        reviewed_at: new Date().toISOString(), note: a.reason, sha256: a.sha256 || old.sha256 || '',
        lastEvidence: { taskId: a.taskId, media: a.media, title: a.title } };
    }
    atomicWrite(file, JSON.stringify(doc, null, 2) + '\n');
    files.push(file);
  }
  return files;
}
module.exports = { attribution, buildRecords, writeOutcomeLedger, reviewActions, applyReviewActions, imagesFromPayload };
