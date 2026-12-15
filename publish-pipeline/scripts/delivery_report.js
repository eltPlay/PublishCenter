'use strict';
// delivery_report.js —— 交付底账的命令行入口（1023 第二轮）。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\delivery_report.js                      # 今天
//   runtime\node\node.exe ... delivery_report.js --date 2026-10-22 --ent 示例企业A
//   runtime\node\node.exe ... delivery_report.js --json                                    # 只出 JSON，不落文件
//   runtime\node\node.exe ... delivery_report.js --no-md                                   # 出文本但不写索引
//   runtime\node\node.exe ... delivery_report.js --check                                   # 门禁模式：只按退码说话
//   runtime\node\node.exe ... delivery_report.js --root <夹具目录>                        # 夹具/排查：换根跑，不动真仓
//   runtime\node\node.exe ... delivery_report.js --root <夹具> --ops-root <夹具ops> --share-root <夹具share>
//        ⚠ 1112：--root 只换业务数据根，客户机通道根与共享位要显式给，否则夹具结论会混进真机心跳/告警。
//
// 退码：0＝当天没有阻塞/缺口；2＝有（底账判到 block / partial / **not-started**）；3＝数据源读不了或参数错。
// 1102 I1：「零动作」以前退 0 —— 客户一行 not-started 被当成「无阻塞/缺口」，页面与门禁都说 OK，
//   而实际可能一篇都没发。现在 not-started 也算坏；数据源读不到（sourceErrors / onboardingErrors）
//   一律退 3，且**在 --check 下也要打印出来**（旧实现只在非 check 模式打印——门禁最需要看的就是它）。
// ⚠ 退码 2 说的是**业务当天没跑完**，不是脚本坏了——脚本坏了是 3，两者必须分开（否则门禁红了却不知道该修代码还是该补稿）。
//
// 默认还会把当日索引落到 产物库/文档/交付索引-<YYYYMMDD>.md（原子写：tmp + rename）。
const fs = require('fs');
const path = require('path');
const { WS_ROOT } = require('../lib/wsroot');
const ledger = require('../lib/delivery-ledger');

function parseArgs(argv) {
  const o = { date: null, ent: null, json: false, noMd: false, md: null, check: false, root: null, opsRoot: null, shareRoot: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--date') o.date = argv[++i];
    else if (a === '--ent') o.ent = argv[++i];
    else if (a === '--json') o.json = true;
    else if (a === '--no-md') o.noMd = true;
    else if (a === '--check') o.check = true;
    else if (a === '--root') o.root = argv[++i];
    else if (a === '--ops-root') o.opsRoot = argv[++i];
    else if (a === '--share-root') o.shareRoot = argv[++i];
    else if (a === '--md') { if (argv[i + 1] && !argv[i + 1].startsWith('--')) o.md = argv[++i]; else o.noMd = true; }
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('未知参数：' + a);
  }
  return o;
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  try { fs.writeFileSync(tmp, text, 'utf8'); fs.renameSync(tmp, file); }
  catch (e) { try { fs.rmSync(tmp, { force: true }); } catch (_) {} throw e; }
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); }
  catch (e) { console.error('参数错：' + e.message); return 3; }
  if (opts.help) {
    console.log('用法：delivery_report.js [--date YYYY-MM-DD] [--ent 企业名] [--json|--no-md|--check] [--md <路径>] [--root <夹具目录>] [--ops-root <通道根>] [--share-root <共享位>]');
    console.log('退码 0＝当天无阻塞/缺口；2＝有（业务没跑完，含 not-started）；3＝数据源读不了/参数错。');
    return 0;
  }
  let report;
  try {
    report = ledger.collect({
      date: opts.date || undefined, ent: opts.ent || undefined, root: opts.root || undefined,
      opsRoot: opts.opsRoot || undefined, shareRoot: opts.shareRoot || undefined
    });
  }
  catch (e) { console.error('底账聚合失败：' + e.message); return 3; }

  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else if (!opts.check) console.log(ledger.renderText(report));

  let mdPath = null;
  if (!opts.json && !opts.noMd && !opts.check) {
    const compact = report.date.split('-').join('');
    mdPath = opts.md ? path.resolve(opts.md) : path.join(WS_ROOT, '产物库', '文档', `交付索引-${compact}.md`);
    try { writeAtomic(mdPath, ledger.renderMarkdown(report)); }
    catch (e) { console.error('⚠ 当日索引写盘失败（底账本身已算出）：' + e.message); return 3; }
    if (!opts.check) console.log('\n当日索引已落盘：' + mdPath);
  }
  // 1102 I1：not-started 也是坏。它不是「今天没事」——它是「计划/接入清单里该有的东西一件都没读到」，
  //   与「跑完了」长得一样（旧实现两处都报 OK）。skipped 不在此列：跳过日是明确声明的停摆。
  const BAD = new Set(['blocked', 'partial', 'not-started']);
  const bad = report.customers.filter((c) => BAD.has(c.status));
  const srcErrors = [].concat(report.sourceErrors || [], report.onboardingErrors || []);
  const noCustomers = report.customers.length === 0;
  if (opts.check) {
    // 数据源问题在 check 模式必须出声：门禁只回一个退码，退 3 却不说是哪条，看的人只能猜。
    if (srcErrors.length) console.log('DELIVERY-SOURCE-BAD ' + srcErrors.length + ' 条：' + srcErrors.slice(0, 3).join('；'));
    if (noCustomers) console.log('DELIVERY-NO-CUSTOMERS 一家都没解析出来（接入清单/批次都读不到时不能报 OK）');
    else if (bad.length) console.log(`DELIVERY-BAD ${bad.map((c) => `${c.enterprise}=${c.status}`).join(' ')}`);
    else console.log(`DELIVERY-OK ${report.customers.length} 家当日无阻塞/缺口`);
    // 1112：远程实例承接的客户，公司机只判公司机侧证据；不判红但要显式说清「状态在实例侧核验」。
    const remoteRows = report.customers.filter((c) => c.control && c.control.mode === 'openchamber-remote');
    if (remoteRows.length) console.log(`DELIVERY-REMOTE ${remoteRows.map((c) => c.enterprise).join(' ')} 家由 OpenChamber 远程实例承接，批次状态不在公司机判定`);
  }
  if (!opts.json && !opts.check) {
    // 数据源问题不掩盖：读不到就说读不到，别让「查无」冒充「没干活」。
    if (report.sourceErrors.length) console.log('\n⚠ 数据源问题：' + report.sourceErrors.join('；'));
    if (report.onboardingErrors.length) console.log('\n⚠ 接入清单问题：' + report.onboardingErrors.join('；'));
  }
  // 数据源读不了 ⇒ 3（脚本/数据的问题），业务没跑完 ⇒ 2。两者混在一起时以 3 为准：
  // 「读不到」比「没跑完」更需要先修，且 2 会把读不到说成业务缺口。
  if (srcErrors.length || noCustomers) return 3;
  return bad.length ? 2 : 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main, parseArgs, writeAtomic };