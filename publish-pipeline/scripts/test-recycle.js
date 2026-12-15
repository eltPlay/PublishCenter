// scripts/test-recycle.js —— 平台级「跑完即关」（--recycle）判据回归
//
// 为什么要有：关实例是**会丢 Cookie、会打断人工操作**的动作，判据不能只靠人记。
//   lib/driver.js 的 shouldRecycle 是纯函数（无 I/O），本脚本直接断言它的四条判据与优先级，
//   以及 0922 新增的 watch 心跳年龄闸（含边界与缺时间戳时的保守分支）；
//   再用源码断言把 index.js 的接线钉住（开关被删、护栏被摘、白名单语义回退都会在这里红）。
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-recycle.js
const fs = require('fs');
const path = require('path');
const driver = require('../lib/driver');

let fail = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  ✓ ' + name); return; }
  fail++;
  console.log('  ✗ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''));
}

console.log('\nA. shouldRecycle 判据（纯函数）');
const base = { enabled: true, usedByBatch: true, isLastUse: true, watchSrc: 'publish' };
check('未开启 --recycle → 不回收',
  driver.shouldRecycle({ ...base, enabled: false }).recycle === false,
  driver.shouldRecycle({ ...base, enabled: false }));
check('本批未用过该实例 → 不回收（别动别人的实例）',
  driver.shouldRecycle({ ...base, usedByBatch: false }).recycle === false);
check('watch 保活（有人正在操作）→ 不回收',
  driver.shouldRecycle({ ...base, watchSrc: 'watch' }).recycle === false);
check('该平台本批还有其它篇目 → 不回收',
  driver.shouldRecycle({ ...base, isLastUse: false }).recycle === false);
check('四条都满足 → 回收',
  driver.shouldRecycle(base).recycle === true, driver.shouldRecycle(base));
check('优先级：watch 优先于 isLastUse（两个都命中时仍不关）',
  driver.shouldRecycle({ ...base, isLastUse: true, watchSrc: 'watch' }).recycle === false);
check('心跳为 null（没人操作）不拦回收',
  driver.shouldRecycle({ ...base, watchSrc: null }).recycle === true);

// 0922 新增：watch 心跳的**年龄闸**。原先只看 src、不看年龄，而 open-platform.js 关窗后不清 .publishing，
//   一条残留 watch 心跳能让该平台永久不可回收（现场身份证：两家 weixin 的 .publishing 停在 10:37/10:38，
//   进程早没了）。TTL 必须与 lib/idle-close.js 判据③同源。
const { HEARTBEAT_TTL_MS } = require('../lib/heartbeat');
const NOW = 1790000000000;
const w = (mins, extra) => driver.shouldRecycle({ ...base, watchSrc: 'watch', watchTs: NOW - mins * 60000, now: NOW, ...extra });
check('0922：TTL 与空闲回收器同源（15 分钟）', HEARTBEAT_TTL_MS === 15 * 60 * 1000, HEARTBEAT_TTL_MS);
check('0922：watch 心跳新鲜（5 分钟前）→ 不回收', w(5).recycle === false, w(5).reason);
check('0922：watch 心跳超龄（16 分钟前）→ 视为残留，不再挡回收', w(16).recycle === true, w(16).reason);
check('0922：正好 15 分钟算超龄（判据是 age < TTL 才拦）', w(15).recycle === true, w(15).reason);
check('0922：超龄判定带进理由里（日志里能直读"超龄"）', /超龄/.test(w(16).reason), w(16).reason);
check('0922：watch 心跳无时间戳 → 保守不回收（宁可漏回收，也不关掉人在看的窗口）',
  driver.shouldRecycle({ ...base, watchSrc: 'watch', watchTs: undefined, now: NOW }).recycle === false
  && driver.shouldRecycle({ ...base, watchSrc: 'watch', watchTs: 0, now: NOW }).recycle === false);
check('0922：watch 超龄但本批还有其它篇 → 仍不回收（理由带"超龄"）',
  w(20, { isLastUse: false }).recycle === false && /超龄/.test(w(20, { isLastUse: false }).reason));
check('0922：不传 now 也不炸（缺省 Date.now()）', typeof driver.shouldRecycle({ ...base, watchSrc: 'watch', watchTs: Date.now() - 60 * 60000 }).recycle === 'boolean');

console.log('\nB. 导出与签名');
check('recycleInstance 已导出且是函数', typeof driver.recycleInstance === 'function');
check('shouldRecycle 已导出且是函数', typeof driver.shouldRecycle === 'function');

console.log('\nC. index.js 接线（源码断言）');
const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
check('存在 --recycle 开关解析', /args\.includes\('--recycle'\)/.test(src));
check('默认开启（0922 语义反转：config.recycleDefault !== false）',
  /const RECYCLE_DEFAULT = cfg\.recycleDefault !== false;/.test(src) && /const RECYCLE = args\.includes\('--recycle'\);/.test(src));
check('0922：白名单写法已摘除（不再有 RECYCLE_ENTS.includes 当开关用）',
  !/RECYCLE_ENTS\.includes/.test(src));
check('0922：例外排除优先于默认开', /if \(RECYCLE_OFF\.includes\(ent\)\) return false;/.test(src));
check('0922：旧键 recycleEnterprises 只用于报配置漂移，不再当名单',
  /RECYCLE_ENTS_LEGACY/.test(src) && /recycleEnterprises 已作废/.test(src));
check('预计算了 lastUse（每平台最后一次使用序号）', /const lastUse = new Map\(\)/.test(src));
check('内层循环取到平台下标 pidx', /for \(const \[pidx, pname\] of/.test(src));
check('回收前先读 watch 心跳（护栏）', /driver\.readPublishing\(pcfg\.profileDir\)/.test(src));
check('回收发生在 clearPublishing / release 之前',
  src.indexOf('driver.shouldRecycle') < src.indexOf('driver.clearPublishing(pcfg.profileDir)')
  && src.indexOf('driver.recycleInstance') < src.indexOf('pubLock.release()'));
check('回收后从 usedPorts 移除（避免批末白跑一次 connect）', /usedPorts\.delete\(pcfg\.port\)/.test(src));
check('批末收尾改用优雅关闭（不再 close 完立刻强杀）',
  /driver\.recycleInstance\(port, log\)/.test(src) && !/await session\.send\('Browser\.close'\)/.test(src.split('for (const port of usedPorts)')[1] || ''));
// 1107：宽松匹配 `if (...recycleFor(ent, pname)...)`——内层判定后续允许追加合取条件
//（1106 起接了 keepOpenPorts 豁免：if (recycleFor(ent, pname) && !keepOpenPorts.has(...))），
// 钉的是「平台名确实传进了开关」，不是括号里只有它一个条件。
check('开关 recycleFor(ent, platform)（1020 起带平台粒度；定时任务不带命令行参数也能生效）',
  /const recycleFor = \(ent, platform\) =>/.test(src) && /if \([^\n]*recycleFor\(ent, pname\)[^\n]*\{/.test(src));
check('1020：企业×平台 例外名单 RECYCLE_OFF_PAIRS 从 config.recycleDisabledPairs 读（数组兜底，键缺失不炸）',
  /RECYCLE_OFF_PAIRS = Array\.isArray\(cfg\.recycleDisabledPairs\)/.test(src));
check('1020：优先级＝--recycle > 企业×平台 > 整企业 > 默认（命令行临时开必须压过例外名单）',
  src.indexOf('if (RECYCLE) return true') < src.indexOf('RECYCLE_OFF_PAIRS.includes')
  && src.indexOf('RECYCLE_OFF_PAIRS.includes') < src.indexOf('if (RECYCLE_OFF.includes(ent))'));
check('1020：内层判定确实把平台名传进去（两处都传，防有人只改外层漏掉 enabled 双保险）',
  (src.match(/recycleFor\(ent, pname\)/g) || []).length >= 2,
  (src.match(/recycleFor\(ent, pname\)/g) || []).length);
check('0922：回收判据收到 watch 心跳时间戳（年龄闸接线）',
  /watchTs: hb && hb\.ts/.test(src));
check('0922：批次开头逐企业打印回收开/关（不再静默）',
  /平台级实例回收 \$\{recycleFor\(e\)/.test(src));
check('0922：「关」的理由指向例外名单（不残留旧的白名单文案）',
  /recycleDisabledEnterprises 例外名单里/.test(src) && !/不在 config\.json 白名单/.test(src));

console.log('\nD. 回收范围（config.json：0922 起「默认开 + 例外排除」）');
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
check('recycleDefault === true（默认对所有企业开）', cfg.recycleDefault === true, cfg.recycleDefault);
check('recycleDisabledEnterprises 是数组（例外排除名单）',
  Array.isArray(cfg.recycleDisabledEnterprises), cfg.recycleDisabledEnterprises);
check('例外名单当前为空（示例企业A与示例企业B都参与回收，示例企业B不再需要单独登记）',
  cfg.recycleDisabledEnterprises.length === 0, cfg.recycleDisabledEnterprises);
check('1020：整企业例外名单仍为空（只允许用企业×平台粒度，别把 15 个平台一起常驻）',
  cfg.recycleDisabledEnterprises.length === 0, cfg.recycleDisabledEnterprises);
check('1020：recycleDisabledPairs 已登记 示例企业A/weixin（会话级 Cookie 那一格）',
  Array.isArray(cfg.recycleDisabledPairs) && cfg.recycleDisabledPairs.includes('示例企业A/weixin'),
  cfg.recycleDisabledPairs);
check('1020：新增的例外必须带说明键（回收例外＝有代价的配置，不许只留一个值）',
  typeof cfg._recyclePairsNote === 'string' && cfg._recyclePairsNote.includes('会话级')
  && cfg._recyclePairsNote.includes('泄漏路径'), (cfg._recyclePairsNote || '').slice(0, 30));
check('0921 的旧键 recycleEnterprises 已从 config.json 摘除（不回退到白名单语义）',
  cfg.recycleEnterprises === undefined, cfg.recycleEnterprises);
check('常驻打印「默认开」提示（避免每批静默）', /平台级实例回收：默认开/.test(src));

console.log('\n' + (fail === 0 ? '全部通过（0 失败）' : `${fail} 项失败`));
process.exit(fail === 0 ? 0 : 1);
