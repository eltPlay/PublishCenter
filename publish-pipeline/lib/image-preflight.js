'use strict';
/** 发前选图单：实际图片 + 目标平台/媒体 + 段落依据 + 封面裁切 + 审核状态。
 * 输出 HTML 与 JSON 两份同源文件；不修改稿件、不触发发布。
 */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const policy = require('./image-policy');

function esc(v) {
  return String(v === undefined || v === null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function writePreview(opts) {
  const req = opts.request || {};
  const result = opts.result || {};
  const out = path.resolve(String(opts.out || ''));
  if (!out) throw new Error('preview 缺输出路径');
  const htmlPath = out.toLowerCase().endsWith('.html') ? out : out + '.html';
  const jsonPath = htmlPath.replace(/\.html$/i, '.json');
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  const picks = result.picks || [];
  const names = picks.map((p) => p.name);
  const similar = policy.similarPairs(names, req.enterprise);
  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    request: {
      enterprise: req.enterprise || '', platform: req.platform || '', media: req.media || '',
      articleType: req.articleType || req.topic || '', title: req.title || '',
    },
    policyVersion: result.policyVersion || policy.fingerprint(req.enterprise),
    result: { ok: result.ok, fallback: !!result.fallback, reason: result.reason || '' },
    picks: picks.map((p) => ({
      name: p.name, path: p.path, slot: p.slot, score: p.score,
      topicScore: p.topicScore, sectionTopicScore: p.sectionTopicScore || 0,
      paragraphMatched: !!p.paragraphMatched, section: p.section || '', hits: p.hits || [],
      usage: p.usage || 0, review: p.review || {},
    })),
    sectionAudit: result.sectionAudit || [],
    similarPairs: similar,
    capacity: result.capacity || null,
    warning: similar.length ? '同篇仍有相似画面，需人工复判' : '',
  };
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

  const cards = picks.map((p, i) => {
    const src = pathToFileURL(path.resolve(p.path)).href;
    const why = (p.hits || []).map((h) => `${h.tag}@${h.where}+${h.s}`).join('、') || '无局部词命中（按全篇相关性候选）';
    const review = p.review || {};
    return `<section class="card">
      <h2>${esc(p.slot || ('正文 ' + i))} · ${esc(p.name)}</h2>
      <div class="badges"><span>${esc(review.status || '?')}</span><span>全篇分 ${esc(p.topicScore)}</span><span>段落分 ${esc(p.sectionTopicScore || 0)}</span><span>近用过 ${esc(p.usage || 0)}</span></div>
      ${p.slot === 'cover' ? `<div class="crops"><figure><img class="wide" src="${src}"><figcaption>16:9 裁切预览</figcaption></figure><figure><img class="square" src="${src}"><figcaption>1:1 裁切预览</figcaption></figure></div>` : `<img class="body-img" src="${src}">`}
      <p><b>选图依据：</b>${esc(why)}</p>
      <p><b>审核来源：</b>${esc(review.source || '?')}</p>
      ${p.section ? `<p><b>对应段落：</b>${esc(p.section.slice(0, 420))}</p>` : ''}
      <p class="path">${esc(p.path)}</p>
    </section>`;
  }).join('\n');
  const warnings = [];
  if (result.fallback) warnings.push('没有形成可发选图：' + (result.reason || '候选不足'));
  if (similar.length) warnings.push('相似画面：' + similar.map((x) => `${x.a} / ${x.b}（${x.distance}）`).join('；'));
  if (!picks.length) warnings.push('没有图片可预览；先补审核或补相关素材。');
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>发前选图单 · ${esc(req.title)}</title><style>
body{font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif;margin:24px;background:#f5f6f8;color:#20242a}main{max-width:1180px;margin:auto}h1{font-size:24px}h2{font-size:17px;word-break:break-all}.meta,.card{background:white;border-radius:12px;padding:16px 20px;margin:14px 0;box-shadow:0 1px 5px #0001}.warn{background:#fff4e5;border-left:4px solid #d97706;padding:12px 16px}.badges{display:flex;gap:8px;flex-wrap:wrap}.badges span{background:#eef2ff;border-radius:20px;padding:3px 10px}.crops{display:flex;gap:20px;flex-wrap:wrap}figure{margin:8px 0}.wide{width:480px;max-width:75vw;aspect-ratio:16/9;object-fit:cover}.square{width:260px;max-width:60vw;aspect-ratio:1;object-fit:cover}.body-img{display:block;max-width:min(100%,760px);max-height:520px;object-fit:contain;margin:12px auto;background:#eee}.path{font:12px monospace;color:#667085;word-break:break-all}figcaption{color:#667085} </style></head>
<body><main><h1>发前选图单</h1><div class="meta"><b>${esc(req.title)}</b><br>企业：${esc(req.enterprise)}　平台：${esc(req.platform)}　媒体/账号：${esc(req.media || '（未指定）')}<br>文章类型：${esc(req.articleType || req.topic || '（未指定）')}<br>策略版本：${esc(report.policyVersion)}<br>生成时间：${esc(report.generatedAt)}</div>
${warnings.length ? `<div class="warn">${warnings.map(esc).join('<br>')}</div>` : ''}${cards}
<p>本页只证明“系统按当前策略选出了这些图”，不构成平台必过承诺。新图、敏感品类和严格媒体仍需人工看实际画面。</p>
</main></body></html>`;
  fs.writeFileSync(htmlPath, html, 'utf8');
  return { htmlPath, jsonPath, report };
}
module.exports = { writePreview, esc };
