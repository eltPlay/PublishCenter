'use strict';
/**
 * geo-media-pause.js —— GEO 官媒建单暂停闸（1118 用户定）
 *
 * 判据单源＝publish-pipeline/references/geo-media-pause.json。改暂停/恢复/白名单只改那个 JSON，
 * 本文件与两个建单脚本都只读它，别在别处写死。
 *
 * 为什么要有它：官媒建单＝花钱步骤（快易播扣费、撤不回）。1118 快易播余额不足，用户要求
 * 「示例企业B明后天只发蓝色河畔、列举网，其余企业都暂时不发官媒，等我说能发了再发」。
 * 光在任务正文里写一句「暂停」是软提醒——下一次会话照旧跑脚本就照旧花钱。所以闸接在
 * 真建单的入口：media_batch_publish.js（示例企业A/示例企业B/示例企业D/示例企业F）与 example_e_geo_publish.js order（示例企业E）。
 *
 * fail-closed：JSON 读不到 / active 字段缺失 / 日期算不出 ⇒ 一律 BLOCK，宁可少发不可多花钱。
 *
 * CLI（完工自检 / 定时任务开工核对）：
 *   node geo-media-pause.js --status                       # 打印当前开关态与例外窗口
 *   node geo-media-pause.js --enterprise 示例企业B --date 2026-11-19 --media 蓝色河畔
 *   node geo-media-pause.js --selftest                     # 自测
 * 退出码：0=放行；3=被暂停拦；2=用法/环境错；selftest 失败=1
 */
const fs = require('fs');
const path = require('path');

const CFG = path.resolve(__dirname, '..', 'references', 'geo-media-pause.json');

function loadConfig() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function localDay(d) {
  if (d) return fmt(d);
  const n = new Date();
  return [n.getFullYear(), String(n.getMonth() + 1).padStart(2, '0'), String(n.getDate()).padStart(2, '0')].join('-');
}
function fmt(d) {
  const s = String(d);
  const m = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[0] : null;
}

// 归一化：去括号注解（列举网(可指定地区)→列举网）、去空白、去后缀；企业名「示例企业B」↔「示例企业B」
function norm(s) {
  return String(s || '').replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, '').trim();
}
function entMatch(a, b) {
  const x = norm(a), y = norm(b);
  return x === y || x.startsWith(y) || y.startsWith(x);
}
function mediaMatch(name, white) {
  const x = norm(name), w = norm(white);
  return x === w || x.startsWith(w) || w.startsWith(x);
}

/**
 * 判定一次建单是否被暂停闸拦。
 * @param {{enterprise:string, date?:string, mediaNames?:string[]}} o
 * @returns {{allow:boolean, reason:string, matched?:object}}
 */
function decide(o) {
  const ent = o && o.enterprise;
  const date = localDay(o && o.date);
  const names = (o && o.mediaNames) || [];
  if (!ent) return { allow: false, reason: 'geo-media-pause: 缺 enterprise，fail-closed 拦' };
  if (!date) return { allow: false, reason: 'geo-media-pause: 日期算不出，fail-closed 拦' };

  let cfg;
  try { cfg = loadConfig(); }
  catch (e) { return { allow: false, reason: 'geo-media-pause: 配置读不到（' + e.message + '），fail-closed 拦' }; }
  if (typeof cfg.active !== 'boolean') return { allow: false, reason: 'geo-media-pause: active 字段缺失，fail-closed 拦' };
  if (cfg.active === false) return { allow: true, reason: 'geo-media-pause: active=false（已恢复，用户说过能发）' };

  const exc = (cfg.exceptions || []).find(x => entMatch(x.enterprise, ent) && date >= x.from && date <= x.until);
  if (!exc) {
    return { allow: false, reason: 'geo-media-pause: 暂停期（' + (cfg.reason || '快易播余额不足') + '），' + ent + ' ' + date + ' 无例外，不建单' };
  }
  if (!names.length) {
    return { allow: true, reason: 'geo-media-pause: ' + ent + ' ' + date + ' 命中例外窗但未指定媒体（选单阶段，建单前会再验白名单）', matched: exc };
  }
  const bad = names.filter(n => !(exc.media || []).some(w => mediaMatch(n, w)));
  if (bad.length) {
    return { allow: false, reason: 'geo-media-pause: ' + ent + ' ' + date + ' 例外窗只允许 ' + (exc.media || []).join('、') + '，下列媒体不在白名单：' + bad.join('、'), matched: exc };
  }
  if (exc.maxPerDay && names.length > exc.maxPerDay) {
    return { allow: false, reason: 'geo-media-pause: ' + ent + ' ' + date + ' 例外窗每天最多 ' + exc.maxPerDay + ' 篇，本次 ' + names.length + ' 篇', matched: exc };
  }
  return { allow: true, reason: 'geo-media-pause: ' + ent + ' ' + date + ' 命中例外窗且媒体全在白名单（' + names.join('、') + '）', matched: exc };
}

function status() {
  const cfg = loadConfig();
  console.log('GEO 官媒暂停闸：' + (cfg.active ? '● 生效中（暂停）' : '○ 已恢复（active=false）'));
  console.log('  配置：' + CFG);
  console.log('  由：' + cfg.by + '　原因：' + cfg.reason);
  console.log('  恢复方式：' + cfg.resumeCondition);
  console.log('  例外窗口：');
  (cfg.exceptions || []).forEach(x => console.log('    · ' + x.enterprise + ' [' + x.from + ' ~ ' + x.until + '] 白名单=' + (x.media || []).join('、') + ' 每天≤' + x.maxPerDay + ' 篇'));
  if (!cfg.active) console.log('  ⚠ 已恢复：所有企业官媒建单放行（仍照常过其余门禁）');
}

function selftest() {
  const cases = [];
  const cfg = loadConfig();
  const orig = cfg.active;
  const check = (name, got, want) => cases.push([name, got === want, 'got=' + got + ' want=' + want]);
  try {
    cfg.active = true;
    fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
    // 暂停期：其余企业全拦
    check('暂停期 示例企业A 11-19 无例外⇒拦', decide({ enterprise: '示例企业A', date: '2026-11-19', mediaNames: ['蓝色河畔'] }).allow, false);
    check('暂停期 示例企业E 11-20⇒拦', decide({ enterprise: '示例企业E', date: '2026-11-20', mediaNames: ['百业网'] }).allow, false);
    check('暂停期 示例企业D 11-24（窗口后）⇒仍拦', decide({ enterprise: '示例企业D', date: '2026-11-24', mediaNames: ['列举网(可指定地区)'] }).allow, false);
    // 示例企业B窗口内白名单放行
    check('示例企业B 11-19 白名单2家⇒放行', decide({ enterprise: '示例企业B', date: '2026-11-19', mediaNames: ['蓝色河畔', '列举网(可指定地区)'] }).allow, true);
    check('示例企业B 11-20 白名单简写⇒放行', decide({ enterprise: '示例企业B', date: '2026-11-20', mediaNames: ['列举网'] }).allow, true);
    // 示例企业B窗口内非白名单拦截
    check('示例企业B 11-19 非白名单媒体⇒拦', decide({ enterprise: '示例企业B', date: '2026-11-19', mediaNames: ['深圳新闻网'] }).allow, false);
    check('示例企业B 11-19 超每天2篇⇒拦', decide({ enterprise: '示例企业B', date: '2026-11-19', mediaNames: ['蓝色河畔', '列举网', '深圳新闻网'] }).allow, false);
    // 示例企业B窗口外全拦（11-21、11-24）
    check('示例企业B 11-21（窗口后）⇒拦', decide({ enterprise: '示例企业B', date: '2026-11-21', mediaNames: ['蓝色河畔'] }).allow, false);
    check('示例企业B 11-18（窗口前）⇒拦', decide({ enterprise: '示例企业B', date: '2026-11-18', mediaNames: ['蓝色河畔'] }).allow, false);
    // 恢复后全放行
    cfg.active = false;
    fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
    check('active=false 示例企业A 11-19⇒放行', decide({ enterprise: '示例企业A', date: '2026-11-19', mediaNames: ['昆山论坛'] }).allow, true);
    check('active=false 示例企业B 11-21⇒放行', decide({ enterprise: '示例企业B', date: '2026-11-21', mediaNames: ['深圳新闻网'] }).allow, true);
  } finally {
    cfg.active = orig;
    fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
  }
  let bad = 0;
  cases.forEach(([n, ok, extra]) => { console.log((ok ? '[OK]   ' : '[FAIL] ') + n + (ok ? '' : ' ' + extra)); bad += ok ? 0 : 1; });
  console.log('\n自测：' + (bad ? '*** ' + bad + ' 例失败 ***' : '全部 ' + cases.length + ' 例通过 ✅'));
  return bad ? 1 : 0;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const get = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  if (argv.includes('--selftest')) process.exit(selftest());
  if (argv.includes('--status')) { try { status(); process.exit(0); } catch (e) { console.error('ERR ' + e.message); process.exit(2); } }
  const ent = get('--enterprise'), date = get('--date'), media = get('--media');
  if (!ent) { console.error('用法：--status | --selftest | --enterprise <企业名> [--date YYYY-MM-DD] [--media "A,B"]'); process.exit(2); }
  const v = decide({ enterprise: ent, date, mediaNames: media ? media.split(',').map(s => s.trim()).filter(Boolean) : [] });
  console.log(v.reason);
  process.exit(v.allow ? 0 : 3);
}

module.exports = { decide, status, selftest, localDay, norm, CFG };
