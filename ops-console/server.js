#!/usr/bin/env node
'use strict';

const http = require('http');
const path = require('path');

const { createApp, DEFAULT_PORT } = require('./src/app');
const { runSelfCheck, formatSelfCheck } = require('./src/selfcheck');
const { DEFAULT_AUTH_URL } = require('./src/auth-manager');

const BANNED_PORTS = new Set([9876, 9881, 9548, 9549, 9890, 9891, 9877]);

const HELP = `发布中心 · 只读状态台（公司机单机，第一阶段）

用法:
  node ops-console/server.js [选项]

选项:
  --port <number>     监听端口（默认 ${DEFAULT_PORT}，环境变量 OPS_CONSOLE_PORT）
  --host <addr>       监听地址（默认 127.0.0.1，环境变量 OPS_CONSOLE_HOST）
  --root <dir>        工作空间根目录（默认仓库根，环境变量 OPS_CONSOLE_ROOT）
  --auth-url <url>    9876 授权中心地址（默认 ${DEFAULT_AUTH_URL}，环境变量 AUTH_MANAGER_URL）
  --check             只做启动自检并退出（0=必需数据源正常，1=异常）
  --help              显示本帮助

边界:
  - 只读：仅 GET/HEAD，没有 POST/写接口；
  - 只解析固定白名单内的本地数据源，不代理 9876、不读取其登录态；
  - 默认只绑 127.0.0.1；
  - 端口 ${[...BANNED_PORTS].join('/')} 已占用或保留，启动前会被拒绝。
`;

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const [flag, inline] = raw.includes('=') ? raw.split(/=(.*)/s, 2) : [raw, undefined];
    const take = () => {
      if (inline !== undefined) return inline;
      i += 1;
      return argv[i];
    };
    switch (flag) {
      case '--port':
        options.port = take();
        break;
      case '--host':
        options.host = take();
        break;
      case '--root':
        options.root = take();
        break;
      case '--auth-url':
        options.authUrl = take();
        break;
      case '--check':
        options.check = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        options.unknown = raw;
    }
  }
  return options;
}

function fail(message) {
  console.error(`[ops-console] ${message}`);
  process.exit(2);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  if (args.unknown) fail(`未知参数: ${args.unknown}（--help 查看用法）`);

  const root = path.resolve(
    args.root || process.env.OPS_CONSOLE_ROOT || path.resolve(__dirname, '..')
  );
  const host = args.host || process.env.OPS_CONSOLE_HOST || '127.0.0.1';
  const authManagerUrl = args.authUrl || process.env.AUTH_MANAGER_URL || DEFAULT_AUTH_URL;

  const portRaw = args.port || process.env.OPS_CONSOLE_PORT || String(DEFAULT_PORT);
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    fail(`端口无效: ${portRaw}（允许 1024-65535）`);
  }
  if (BANNED_PORTS.has(port)) {
    fail(
      `端口 ${port} 已占用或保留（9876 授权中心 / 9881 auth-service / 9548-9549 / 9890-9891 Hub / 9877）。` +
        `请用 --port 或 OPS_CONSOLE_PORT 换一个。`
    );
  }

  const selfHost = host.includes(':') ? `[${host}]` : host;
  const selfOrigin = `http://${selfHost}:${port}`;
  const report = await runSelfCheck({
    root,
    authManagerUrl,
    probeAuth: true,
    selfOrigin,
    timeoutMs: 1200
  });
  console.log(formatSelfCheck(report));

  if (args.check) {
    process.exit(report.ok ? 0 : 1);
  }

  if (!report.ok) {
    console.warn('[ops-console] ⚠ 必需数据源异常，服务仍会启动但页面会显示缺失项（只读，不修复）。');
  }
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    console.warn(`[ops-console] ⚠ 正在监听非回环地址 ${host}；只读接口仍无鉴权，建议保持 127.0.0.1。`);
  }

  const app = createApp({ root, port, selfOrigin, authManagerUrl });
  const server = http.createServer(app.handler);

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      fail(`端口 ${port} 已被占用，换一个: --port 9897`);
    }
    fail(`服务启动失败: ${err.message}`);
  });

  server.listen(port, host, () => {
    console.log('');
    console.log(`发布中心 · 只读状态台已启动: http://${host}:${port}/`);
    console.log('  模式: 单机只读（公司机本地数据；不聚合其它机器，不写任何状态文件）');
    console.log(`  根目录: ${root}`);
    console.log(`  授权中心: ${authManagerUrl}（仅探测/嵌入，不代理、不合并登录态）`);
    console.log('  测试: node --test ops-console/test');
    console.log('  按 Ctrl+C 停止。');
  });

  const shutdown = () => {
    console.log('\n[ops-console] 正在停止（只读服务，无待写入数据）…');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[ops-console] 启动失败:', err);
  process.exit(1);
});
