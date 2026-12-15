#!/usr/bin/env node
// print-port.js —— 打印**本工作空间**的发布中心端口（portBand 已生效），供 .bat / .ps1 调用。
//
// 为什么单独一个脚本而不是在 .bat 里嵌 `node -e "..."`：
//   cmd 的 `for /f ... in (\`...\`)` 套双引号时转义极深，写错一次的结果是**静默取不到值**、
//   然后退回写死的 9876 —— 那正是「副本打开了老空间页面」这类不报错的失败。
//   端口唯一来源仍然是 auth-manager/ports.js，这里只负责把它打印成一行纯数字。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\print-port.js [publishCenter|deployHttp]
const ports = require('../auth-manager/ports');
const service = process.argv[2] || 'publishCenter';
if (process.argv.length > 3 || !['publishCenter', 'deployHttp'].includes(service)) {
  throw new Error('Usage: print-port.js [publishCenter|deployHttp]');
}
process.stdout.write(String(ports.svcPort(service)));
