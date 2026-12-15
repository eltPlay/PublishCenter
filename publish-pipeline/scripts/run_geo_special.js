'use strict';
/**
 * run_geo_special.js —— GEO「专项加发」执行器（日期门，跑一次花一次钱）
 *
 * 为什么单独有它：专项是临时加派的批次（例：12-01/12-02 各 10 篇评测专项）。这类批次
 * 在此之前只写进方案文档，没写进执行入口 ⇒ 05:00 班按常规节跑完就结束，「方案写了」
 * 不等于「会执行」（1201 实测：专项稿 11 篇齐备、当天 0 篇被发）。所以：计划落成
 * `publish-pipeline/cron/geo-special-<YYYYMMDD>.json`，钱只在有这份文件的那天花。
 *
 * 用法：
 *   node publish-pipeline/scripts/run_geo_special.js            # 今天
 *   node publish-pipeline/scripts/run_geo_special.js 20261202
 *   node publish-pipeline/scripts/run_geo_special.js 20261202 --dry-run   # 只核账，不建单
 *   node publish-pipeline/scripts/run_geo_special.js 20261202 --force     # 已有成功结果也重跑
 *
 * 退出码：0＝无专项/已跑过/全部建单成功；1＝有篇目建单失败（其余照建）；2＝用法或环境错；
 *         3＝暂停闸拦住；4＝凭证或计划不自洽（一篇都没发）。
 *
 * 三道前置（缺一不可，任一不过就一篇都不发）：
 *   ① 计划文件存在且 date 与入参一致（防"昨天的计划今天被顺手执行"）；
 *   ② 暂停闸 decide() 放行（真建单是花钱动作，闸是单源 geo-media-pause.json）；
 *   ③ 凭证 manifest 的 articleIds 覆盖计划里每一篇、且 phase=backfilled。
 * 建单本身交给 media_publish.js batch（正文三道门、停用名单、冷却门都在那条唯一入口里），
 * 本脚本只负责「读计划 → 组单 → 调它 → 落结果」，不复制任何判据。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const NODE = path.join(ROOT, 'runtime', 'node', 'node.exe');
const MP = path.join(ROOT, '.workbuddy', 'skills', 'geo-article-publish', 'scripts', 'media_publish.js');
const PAUSE = path.join(ROOT, 'publish-pipeline', 'lib', 'geo-media-pause.js');

function day(arg) {
  if (arg && /^\d{8}$/.test(arg)) return arg.slice(0, 4) + '-' + arg.slice(4, 6) + '-' + arg.slice(6, 8);
  const n = new Date();
  return [n.getFullYear(), String(n.getMonth() + 1).padStart(2, '0'), String(n.getDate()).padStart(2, '0')].join('-');
}
const log = (...a) => console.log('[geo-special]', ...a);

function main() {
  const argv = process.argv.slice(2);
  const dateArg = argv.find((x) => /^\d{8}$/.test(x));
  const dry = argv.includes('--dry-run');
  const force = argv.includes('--force');
  const date = day(dateArg);

  const cfgFile = path.join(ROOT, 'publish-pipeline', 'cron', 'geo-special-' + date.replace(/-/g, '') + '.json');
  if (!fs.existsSync(cfgFile)) {
    log('无专项：' + path.relative(ROOT, cfgFile) + ' 不存在（正常，专项只在有计划的日期跑）');
    process.exit(0);
  }
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  if (cfg.date !== date) {
    log('❌ 计划里的 date=' + cfg.date + ' 与入参 ' + date + ' 不一致，一篇都不发');
    process.exit(4);
  }
  const ent = cfg.enterprise;
  const items = cfg.items || [];
  if (!items.length) {
    log('❌ 计划没有任何篇目');
    process.exit(4);
  }

  const resultFile = path.join(ROOT, 'publish-pipeline', 'out', 'geo-special-' + date.replace(/-/g, '') + '.result.json');
  if (fs.existsSync(resultFile) && !force) {
    const prev = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    if (prev.status === 'ok') {
      log('已跑过（' + prev.at + '，' + prev.ok + '/' + prev.total + ' 建单成功），加 --force 才重跑');
      process.exit(0);
    }
  }

  // ② 暂停闸：真建单是花钱动作，闸是单源；dry-run 也照样问一遍，好让报告能说明白为什么没发
  const pause = require(PAUSE).decide({ enterprise: ent, date, mediaNames: items.map((x) => x.m) });
  log('暂停闸：' + pause.reason);
  if (!pause.allow) {
    log('⏭ 暂停闸未放行 ⇒ 本次一篇都不建单');
    process.exit(dry ? 0 : 3);
  }

  // ③ 凭证：manifest 必须覆盖计划每一篇
  const manifestPath = path.join(ROOT, cfg.manifest || '');
  if (!cfg.manifest || !fs.existsSync(manifestPath)) {
    log('❌ 凭证文件不存在：' + (cfg.manifest || '(计划未写 manifest)') + ' ⇒ 一篇都不发；先按「导入 → --refresh-evidence」重建凭证');
    process.exit(4);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const owned = new Set((manifest.articleIds || []).map(Number));
  const missing = items.filter((x) => !owned.has(Number(x.a)));
  if (missing.length) {
    log('❌ 凭证缺 ' + missing.length + ' 篇：' + missing.map((x) => '#' + x.a).join(',') + ' ⇒ 一篇都不发');
    process.exit(4);
  }
  if (manifest.phase !== 'backfilled') {
    log('❌ 凭证 phase=' + manifest.phase + '（要 backfilled）⇒ 一篇都不发');
    process.exit(4);
  }

  const planFile = path.join(ROOT, '临时文件', '_geo_special_plan_' + date.replace(/-/g, '') + '.json');
  fs.mkdirSync(path.dirname(planFile), { recursive: true });
  fs.writeFileSync(planFile, JSON.stringify(items.map((x) => ({ a: x.a, r: x.r, m: x.m })), null, 1), 'utf8');

  const args = [MP, 'batch', planFile, ent, '--manifest', manifestPath];
  if (cfg.reason) args.push('--reason', cfg.reason);
  // 专项期「同一篇隔天换一家媒体」是明写允许的（12-01/12-02 复用同批稿）：
  //   不放这一条，safeSubmit 会按「同篇别家媒体有活单」判重、整篇不发。
  if (cfg.allowMultiMedia) args.push('--allow-multi-media');
  if (cfg.skipPlanCheck) args.push('--skip-plan-check');
  if (cfg.skipIntervalCheck) args.push('--skip-interval-check');
  log('组单 ' + items.length + ' 篇 / ' + new Set(items.map((x) => x.m)).size + ' 家' + (dry ? '（dry-run 只核不建）' : ''));
  if (dry) {
    items.forEach((x) => log('  #' + x.a + ' → ' + x.m + '（' + x.r + '）' + (x.serial ? ' ' + x.serial : '')));
    log('dry-run 结束：未建单');
    process.exit(0);
  }

  const env = Object.assign({}, process.env, { NO_PROXY: '127.0.0.1,localhost' });
  const r = spawnSync(NODE, args, { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out = (r.stdout || '') + (r.stderr || '');
  console.log(out.trim());

  const okCount = (out.match(/^OK /gm) || []).length;
  const ngCount = (out.match(/^NG /gm) || []).length;
  const status = r.status === 0 && okCount > 0 ? 'ok' : (okCount > 0 ? 'partial' : 'failed');
  fs.mkdirSync(path.dirname(resultFile), { recursive: true });
  fs.writeFileSync(resultFile, JSON.stringify({
    at: new Date().toISOString(), date, enterprise: ent, status,
    total: items.length, ok: okCount, ng: ngCount, exit: r.status,
    items: items.map((x) => ({ a: x.a, r: x.r, m: x.m, serial: x.serial })),
    log: out.slice(-4000),
  }, null, 1), 'utf8');
  log('结果：' + status + ' ' + okCount + '/' + items.length + ' 建单成功 → ' + path.relative(ROOT, resultFile));
  if (status === 'ok') {
    log('下一步：media_publish.js ledger ' + date + ' ' + ent + '（台账篇数与常规批合并后写报告）');
  }
  process.exit(status === 'ok' ? 0 : 1);
}

main();
