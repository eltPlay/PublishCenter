// lib/heartbeat.js —— 发布心跳的**有效期与文件名，单一来源**（0920 收口）
//
// 为什么单独一个文件：这个「15 分钟」此前在仓里写了三份——lib/driver.js:207、lib/idle-close.js:24、
//   scripts/open-platform.js:100，三处注释互相声称"与另一处保持一致/对齐"，但**没有任何机器校验**。
//   它同时是 规范/发布管线运维.md「空闲回收」铁律③的判据，漂了的后果是两头都错：
//   调小 → 用户正在看页面时被空闲回收顶掉；调大 → 实例永不回收。
//
// ⚠ 本文件除了 path 不许引任何依赖：lib/idle-close.js 是**刻意保持的纯函数模块**
//   （回归测试 test-idle-close.js 要在无浏览器、无网环境跑），
//   所以不能为了取一个常量去 require 会拉起 playwright 的 lib/driver.js。
const path = require('path');

// 15 分钟 = 单篇上限 480s + 篇间休息 2min 的余量；超时视为残留心跳，自动失效、不再挡巡检
const HEARTBEAT_TTL_MS = 15 * 60 * 1000;
const HEARTBEAT_TTL_MIN = HEARTBEAT_TTL_MS / 60000;

// 心跳文件位置：<profileDir>/.publishing（内容 {ts, src}，src='publish'|'watch'，判据见 lib/publish-feed.js 的 classifyLive）
function publishingFile(profileDir) { return path.join(profileDir, '.publishing'); }

module.exports = { HEARTBEAT_TTL_MS, HEARTBEAT_TTL_MIN, publishingFile };
