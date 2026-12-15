'use strict';
/**
 * geo-website-pause.js —— GEO 后台「官网内容」停发闸（1120 用户定）
 *
 * 判据单源＝publish-pipeline/references/geo-website-pause.json。改停发/恢复/名单只改那个 JSON，
 * 本文件与 create_website_content.js 都只读它，别在别处写死。
 *
 * 为什么要有它：1120 用户说「示例企业A GEO 官网可以停发了，反正访问也看不见，example 照旧」。
 * 光在任务正文写一句「停发」是软提醒——下一次会话照跑 generator 就照发。所以闸接在
 * create_website_content.js 入口（GEO 后台官网内容＝第四节），fail-closed；example 真官网
 * 走另一个脚本 publish.js（第五节），不受本闸影响。
 *
 * fail-closed：JSON 读不到 / active 字段缺失 / 名单读不到 ⇒ 一律 BLOCK。
 *
 * CLI：
 *   node geo-website-pause.js --status                         # 打印当前停发态
 *   node geo-website-pause.js --enterprise 示例企业A             # 0=放行；3=被停发闸拦
 *   node geo-website-pause.js --selftest                        # 自测
 * 退出码：0=放行；3=被拦；2=用法/环境错；selftest 失败=1
 */
const fs = require('fs');
const path = require('path');

const CFG = path.resolve(__dirname, '..', 'references', 'geo-website-pause.json');

function loadConfig() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function norm(s) {
  return String(s || '').replace(/\s+/g, '').trim();
}
function entIn(name, list) {
  const x = norm(name);
  if (!x) return false;
  return (list || []).some((e) => {
    const y = norm(e);
    if (!y) return false; // 空名单项不得误伤所有企业（startsWith('') 恒真陷阱）
    return x === y || x.startsWith(y) || y.startsWith(x);
  });
}

/**
 * 判定核心（可注入 cfg，供 selftest 逐分支覆盖）。
 * @param {object|null} cfg 配置对象；null/undefined＝配置读不到 ⇒ fail-closed
 * @param {{enterprise:string, dryRun?:boolean}} o
 * @returns {{allow:boolean, reason:string}}
 */
function decideWith(cfg, o) {
  const ent = o && o.enterprise;
  if (!ent) return { allow: false, reason: 'geo-website-pause: 缺 enterprise，fail-closed 拦' };
  if (!cfg || typeof cfg !== 'object') return { allow: false, reason: 'geo-website-pause: 配置读不到，fail-closed 拦' };
  if (typeof cfg.active !== 'boolean') return { allow: false, reason: 'geo-website-pause: active 字段缺失，fail-closed 拦' };
  if (!Array.isArray(cfg.enterprises)) return { allow: false, reason: 'geo-website-pause: enterprises 名单读不到，fail-closed 拦' };
  // 演练不产生数据，放行（与 geo-media-pause 的 dry-run 口径一致）
  if (o.dryRun) return { allow: true, reason: 'geo-website-pause: --dry-run 演练，放行' };
  if (cfg.active === false) return { allow: true, reason: 'geo-website-pause: active=false（已恢复，用户说能发了）' };
  if (entIn(ent, cfg.enterprises)) {
    return { allow: false, reason: 'geo-website-pause: ' + ent + ' GEO 官网内容已停发（' + (cfg.reason || '访问也看不见') + '）；example.com 真官网不受影响，照旧发布' };
  }
  return { allow: true, reason: 'geo-website-pause: ' + ent + ' 不在停发名单，放行' };
}

/** 生产入口：从磁盘读配置后交给 decideWith。 */
function decide(o) {
  let cfg;
  try { cfg = loadConfig(); }
  catch (e) { return decideWith(null, o); }
  return decideWith(cfg, o);
}

function selftest() {
  const results = [];
  const chk = (name, cond) => results.push({ name, ok: !!cond });
  const ON = { active: true, enterprises: ['示例企业A'], reason: '访问也看不见，停发；example 照旧' };
  // 1. active=true + 命中企业 ⇒ 拦
  chk('active=true 命中企业被拦', decideWith(ON, { enterprise: '示例企业A' }).allow === false);
  // 2. 企业名前缀归一命中
  chk('企业名前缀归一命中', decideWith(ON, { enterprise: '示例企业A' }).allow === false);
  // 3. 非名单企业放行
  chk('非名单企业放行', decideWith(ON, { enterprise: '示例企业B' }).allow === true);
  // 4. active=false ⇒ 放行（还原态）
  chk('active=false 放行', decideWith({ ...ON, active: false }, { enterprise: '示例企业A' }).allow === true);
  // 5. dry-run 放行（即使 active=true）
  chk('dry-run 放行', decideWith(ON, { enterprise: '示例企业A', dryRun: true }).allow === true);
  // 6. active 缺失 ⇒ fail-closed
  chk('active 缺失 fail-closed', decideWith({ enterprises: ['示例企业A'] }, { enterprise: '示例企业A' }).allow === false);
  // 7. enterprises 缺失 ⇒ fail-closed
  chk('enterprises 缺失 fail-closed', decideWith({ active: true }, { enterprise: '示例企业A' }).allow === false);
  // 8. 缺 enterprise ⇒ fail-closed
  chk('缺 enterprise fail-closed', decideWith(ON, {}).allow === false);
  // 9. 名单含空串不误伤所有企业
  chk('空名单项不误伤', decideWith({ active: true, enterprises: [''] }, { enterprise: '示例企业A' }).allow === true);
  // 10. 配置读不到 ⇒ fail-closed
  chk('配置读不到 fail-closed', decideWith(null, { enterprise: '示例企业A' }).allow === false);
  // 11. 真机 status 一致性：磁盘配置现读，命中企业必须拦
  chk('真配置命中企业被拦', decide({ enterprise: '示例企业A' }).allow === false);

  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log((r.ok ? '[OK]   ' : '[FAIL] ') + r.name);
  console.log('\n自测：' + (failed.length ? failed.length + ' 例失败 ❌' : results.length + ' 例全部通过 ✅'));
  return failed.length === 0;
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) process.exit(selftest() ? 0 : 1);
  if (argv.includes('--status')) {
    let cfg;
    try { cfg = loadConfig(); }
    catch (e) { console.log('STATUS 读不到配置：' + e.message + '（fail-closed，所有 GEO 官网发布都会被拦）'); process.exit(3); }
    const active = cfg.active;
    const state = active === true ? '已停发' : active === false ? '已恢复' : '配置异常(active 非布尔)';
    console.log('STATUS ' + state + ' | active=' + active + ' | 名单=' + JSON.stringify(cfg.enterprises)
      + ' | 原因=' + (cfg.reason || '-'));
    console.log('scope: ' + (cfg.scope || '-'));
    console.log('恢复: ' + (cfg.resumeCondition || '用户说能发了⇒active=false'));
    process.exit(active === true || typeof active !== 'boolean' ? 3 : 0);
  }
  const i = argv.indexOf('--enterprise');
  const ent = i >= 0 ? argv[i + 1] : null;
  const d = decide({ enterprise: ent });
  console.log(d.reason);
  process.exit(d.allow ? 0 : 3);
}

if (require.main === module) main();
module.exports = { decide, decideWith, selftest, loadConfig };
