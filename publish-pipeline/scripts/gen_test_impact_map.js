#!/usr/bin/env node
'use strict';
// gen_test_impact_map.js —— 生成「文件 → auto 测试」映射表（test-lane 提交钩子按改动选测的唯一依据）。
//
// 自动推导部分从每支 auto 测试正文里的 require / path.join(resolve) / Python import /
// 路径字面量反推；反推不到的目录级依赖登记在 ../lib/test-impact.js 的 EXPLICIT（每条写 why）。
// 产物：publish-pipeline/references/test-impact-map.json（入 git）。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\gen_test_impact_map.js           # 重新生成
//   runtime\node\node.exe publish-pipeline\scripts\gen_test_impact_map.js --check   # 只校验是否过期（过期退 1）
//   runtime\node\node.exe publish-pipeline\scripts\gen_test_impact_map.js --json    # 打印映射表
const path = require('path');
const lane = require('../lib/test-lane');
const impact = require('../lib/test-impact');

const WS = path.resolve(__dirname, '..', '..');
const argv = process.argv.slice(2);

function main() {
  if (argv.includes('--check')) {
    const r = impact.checkFresh(WS, lane.MANIFEST);
    console.log(r.ok ? '[impact] 映射表是最新的' : '[impact] ' + r.reason);
    process.exit(r.ok ? 0 : 1);
  }
  if (argv.includes('--json')) {
    console.log(JSON.stringify(impact.buildMap(WS, lane.MANIFEST), null, 2));
    return;
  }
  const map = impact.writeMap(WS, lane.MANIFEST);
  const inferred = map.entries.filter((e) => e.source === 'inferred').length;
  const explicit = map.entries.filter((e) => e.source === 'explicit').length;
  console.log(`[impact] 已写 ${impact.MAP_REL}`);
  console.log(`[impact] auto ${map.autoTests.length} 支｜映射条目 ${map.entries.length}（自动 ${inferred}／显式 ${explicit}）｜无依赖反推 ${map.unmappedTests.length} 支${map.unmappedTests.length ? '：' + map.unmappedTests.join(', ') : ''}`);
}

try { main(); } catch (e) { console.error('[gen_test_impact_map] ' + (e && e.message || e)); process.exit(1); }
