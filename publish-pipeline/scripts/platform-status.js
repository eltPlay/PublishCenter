#!/usr/bin/env node
// scripts/platform-status.js —— 平台后台状态探针的 CLI 入口。
//
// 为什么单开这一个薄壳：9876 的 /api/platform-status 用 runNode spawn 一个**独立进程**跑查询
// （和 scripts/open-platform.js 同一种接法）——探针要 connectOverCDP、必要时同步拉起浏览器
// （driver.ensureChrome 是阻塞实现），放进 9876 主进程会把授权卡片的 5 秒轮询一起卡住。
// 逻辑全在 lib/platform-status.js（含 --selftest 与平台适配器），这里只转发。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\platform-status.js <企业> <平台> [--json]
//       自测：... platform-status.js --selftest

const ps = require('../lib/platform-status');

ps.runCli().catch((e) => {
  console.error('平台状态探针异常：' + String((e && e.message) || e).slice(0, 200));
  process.exit(3);
});