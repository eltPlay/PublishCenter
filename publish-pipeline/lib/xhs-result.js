// lib/xhs-result.js —— 小红书「到底发没发出去、链接是哪篇」的判据（1102 B2）。
//
// 事故形状：旧实现把 `https://creator.xiaohongshu.com/publish/success` 当文章链接**硬编码返回**，
// 而 `navigatedAway = !finalUrl.includes('/publish/publish')` 把「被踢回主页」也当成功。
// 结果：链接汇总与访客可见性核验打开的是同一个非笔记页，整个平台可能假绿。
//
// 现在的判据：
//   · 成功只认「成功路由」或页面上的成功文案；主页/登录/风控页一律失败；
//   · 链接只认笔记管理页里取到的 noteId（24 位十六进制）；取不到就留空并标 link-unavailable，
//     宁可让底账报「缺公开链接」，也不写一个假的。
// 纯函数，不碰 Playwright —— 夹具直接喂 URL/文案/候选行。
'use strict';

// 成功路由：发布成功页、单篇笔记页、笔记管理页都算「发布动作走完了」。
const SUCCESS_ROUTE = /\/(?:publish\/success|publish\/note(?:[/?#]|$)|note-manager(?:[/?#]|$))/i;
// 被踢走：登录/验证/风控/错误页。命中即失败，哪怕页面上还留着「发布成功」字样。
const KICKED_ROUTE = /(?:login|passport|captcha|verify|error|404)/i;
const NOTE_ID_RE = /(?:\/note\/|\/explore\/|[?&]noteId=)([0-9a-f]{24})/i;

function extractNoteId(s) {
  const m = String(s == null ? '' : s).match(NOTE_ID_RE);
  return m ? m[1].toLowerCase() : '';
}

/**
 * 发布/暂存是否成功。
 * @returns {{ok:boolean, via?:string, reason?:string}}
 *   ok=true: via=success-route | marker
 *   ok=false: reason=kicked-out | no-action | left-to-unknown
 */
function decide({ draft, actionOk, finalUrl, successMsg }) {
  const url = String(finalUrl == null ? '' : finalUrl);
  if (KICKED_ROUTE.test(url)) return { ok: false, reason: 'kicked-out' };
  if (!actionOk) return { ok: false, reason: 'no-action' };
  if (SUCCESS_ROUTE.test(url)) return { ok: true, via: 'success-route' };
  if (String(successMsg || '').trim()) return { ok: true, via: 'marker' };
  // 离开了编辑页却没到成功路由（典型：被带回主页）——旧实现把这种也记成功。
  return { ok: false, reason: 'left-to-unknown' };
}

function norm(s) {
  return String(s == null ? '' : s).normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

/**
 * 从笔记管理页抠出来的候选里挑本篇。
 * @param {Array<{href?:string,url?:string,text?:string}>} candidates
 * @param {string} title
 * @returns {{noteId:string,url:string,reason:string}} reason=title|latest|none
 */
function pickNote(candidates, title) {
  const list = (Array.isArray(candidates) ? candidates : [])
    .map((c) => {
      const href = String((c && (c.href || c.url)) || '');
      const text = String((c && c.text) || '');
      const id = extractNoteId(href) || extractNoteId(text);
      return id ? { id, href, text } : null;
    })
    .filter(Boolean);
  if (!list.length) return { noteId: '', url: '', reason: 'none' };
  const t = norm(title);
  const hit = t
    ? list.find((x) => {
      const n = norm(x.text);
      return n && n.length >= 8 && (n.includes(t) || t.includes(n));
    })
    : null;
  const chosen = hit || list[0];
  return { noteId: chosen.id, url: 'https://www.xiaohongshu.com/explore/' + chosen.id, reason: hit ? 'title' : 'latest' };
}

/** 适配器返回值里的链接字段：没有 noteId 就留空，并显式标 link-unavailable。 */
function linkFields(note) {
  if (note && note.noteId) return { url: note.url, articleId: note.noteId, linkUnavailable: false };
  return { url: '', articleId: null, linkUnavailable: true };
}

module.exports = { SUCCESS_ROUTE, KICKED_ROUTE, extractNoteId, decide, pickNote, linkFields };
