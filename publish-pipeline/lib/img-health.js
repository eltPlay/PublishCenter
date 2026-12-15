// 头条正文配图健康账（1111 用户定，取代 1026/1028 的「仍失败就降级无图、文章照发、不判该篇失败」）
//
// 为什么要换：旧取舍的前提是「平台间歇抽风」（1026/1028 取证确实是几秒之间先拒后成）。
// 11-10/11-11 实测前提已经不成立——两天 15 张正文图 0 成功（同期封面通道 5 发 5 成），
// 端点回 code 1050「图片上传失败」，连 11-09 成功过的旧图库文件也照样 1050 ⇒ 账号/端点级持续拒绝。
// 旧取舍在这种状态下等于「把无图稿源源不断发出去，而账上全是 ✅」：两天 5 篇没人知道，
// 是用户看前台页面才发现的。⇒ 缺图必须当场判负，且当日一次都没成就停手，别再往外堆。
//
// 两条判据分工（都在适配器里调用，本模块只管记账与判定，不碰浏览器）：
// ① decide()：单篇——上传成功数 < 打算插的张数 ⇒ 不提交（blocked），别发无图稿；
//    已提交后前台实读到的图数少了 ⇒ 只 warn（已对外生效只记档不回滚，1015 定）。
// ② isBroken()：跨篇熔断——同一企业当日 0 成功且累计被拒 ≥3 张 ⇒ 后续篇目进适配器即 blocked，
//    不拉实例、不消耗 Cookie 会话，报告里点名等人处理。
//
// 状态文件默认 publish-pipeline/out/toutiao_img_health.json（out/ 已在打包排除清单里）；
// 按日期滚动：文件里的 date 与今天不同就当空的开始，不需要谁去清。
'use strict';
const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = path.join(__dirname, '..', 'out', 'toutiao_img_health.json');
const BREAKER_MIN_REJECTED = 3;   // 当日累计被拒张数下限（且成功数为 0）才熔断，避免单篇抽风就停整平台
const MAX_CODES = 6;              // 只留前几种原始 code，够定位即可，别把文件养成日志

function todayLocal() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function blank() { return { date: '', ents: {} }; }

function readState(file, date) {
  const day = date || todayLocal();
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file || DEFAULT_FILE, 'utf8')); } catch (e) { return { day, ents: {} }; }
  if (!raw || typeof raw !== 'object' || !raw.ents || raw.date !== day) return { day, ents: {} };
  return { day, ents: raw.ents };
}

function writeState(st, file) {
  const target = file || DEFAULT_FILE;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = target + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st, null, 1), 'utf8');
    fs.renameSync(tmp, target);   // 原子替换：多平台并发写同一个文件时别留半截 JSON
  } catch (e) { /* 记账写不进去不该把发布带崩：最坏退化成「熔断判据看不见今天」*/ }
  return st;
}

function entry(st, ent) {
  if (!st.ents[ent]) st.ents[ent] = { ok: 0, rejected: 0, codes: {}, breaker: false };
  return st.ents[ent];
}

// 每张正文图上传后记一笔；breaker 在记账时算好，读侧只判布尔
function record(opts) {
  const o = opts || {};
  const ent = String(o.ent || '');
  if (!ent) return null;
  const st = readState(o.file, o.date);
  const e = entry(st, ent);
  if (o.ok) e.ok++;
  else {
    e.rejected++;
    const code = String(o.code || 'unknown');
    const keys = Object.keys(e.codes);
    if (e.codes[code] === undefined && keys.length < MAX_CODES) e.codes[code] = 0;
    if (e.codes[code] !== undefined) e.codes[code]++;
  }
  e.breaker = e.ok === 0 && e.rejected >= BREAKER_MIN_REJECTED;
  writeState({ date: st.day, ents: st.ents }, o.file);
  return e;
}

function stateOf(opts) {
  const o = opts || {};
  const st = readState(o.file, o.date);
  return st.ents[String(o.ent || '')] || { ok: 0, rejected: 0, codes: {}, breaker: false };
}

function isBroken(opts) { return !!stateOf(opts).breaker; }

// 单篇判据：want=打算插几张（存在的文件数），got=上传成功几张，
// dom=前台/编辑器实读到的正文 img 数，titleSeen=文章页标题是否已渲染（没渲染就别拿 dom 当证据）
function decide(o) {
  const want = Number(o && o.wantImgs) || 0;
  const got = Number(o && o.gotImgs) || 0;
  const dom = o && o.domImgs === undefined ? null : Number(o.domImgs);
  if (want === 0) return { level: 'ok', why: '本篇本来就没有正文配图' };
  if (got < want) {
    return { level: 'fail', why: '正文配图只传上 ' + got + '/' + want + ' 张——缺图稿不提交（1111 定，旧「降级照发」已作废）' };
  }
  if (dom === null) return { level: 'ok', why: '上传全成功，前台图数未读（不判）' };
  if (o.titleSeen === false) {
    return { level: 'warn', why: '前台标题还没渲染（审核时滞），实读图数 ' + dom + ' 不作判据' };
  }
  if (dom < want) {
    return { level: 'warn', why: '已提交且上传全成功，但前台正文只读到 ' + dom + '/' + want + ' 张——已对外生效只记档，不回滚重发' };
  }
  return { level: 'ok', why: '前台正文图数 ' + dom + '/' + want + ' 对得上' };
}

module.exports = { DEFAULT_FILE, BREAKER_MIN_REJECTED, todayLocal, readState, record, stateOf, isBroken, decide };
