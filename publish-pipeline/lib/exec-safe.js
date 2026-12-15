// ============================================================
// lib/exec-safe.js —— execSync 的「管道失败」兜底
//
// 【为什么需要】0924 事故取证：
//   本机这台进程树里，libuv 为子进程创建**管道**会失败，
//   报 `spawnSync C:\Windows\system32\cmd.exe EBUSY`（errno -4082）。
//   对照实验（同一进程、同一时刻）：
//     · spawnSync(cmd, …, {stdio:'inherit'})      → 正常
//     · spawnSync(直接 exe, …, {encoding:'utf8'}) → 也挂（只要带管道）
//     · execSync(cmd)                             → 挂
//     · 把 stdout 换成临时文件 fd 承接             → 正常
//   后果（当天的真实故障）：driver.js 全靠 execSync 抓输出，
//     probe()（curl 探针）恒返回 false ⇒ ensureChrome 永远抛
//     「浏览器端口 X 启动失败」⇒ 头条/百家号/CSDN/搜狐/B站/快手 全部发不出去。
//
// 【为什么不能只改 probe】portOwnerMatches() 同样走 execSync。
//   它判 false 会让 ensureChrome 放行一个「不属于本企业 profile」的实例，
//   而 killProcessOnPort() 也挂 ⇒ 杀不掉 → 本企业的稿子会发到别家账号上。
//   所以 driver 里所有 execSync 都必须走这里。
//
// 【策略】先按原样调真 execSync；**只在 EBUSY 时**改用文件 fd 兜底重跑。
//   正常机器上零行为变化；异常机器上恢复可用。语义保持：
//   非零退出抛错、encoding 决定返回 string 还是 Buffer、cwd/env/maxBuffer 透传。
// ============================================================
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let seq = 0;

function execSync(command, options) {
  try {
    return cp.execSync(command, options);
  } catch (e) {
    if (e && e.code === 'EBUSY') return execSyncViaFile(command, options || {});
    throw e;
  }
}

function execSyncViaFile(command, options) {
  const stdio = options.stdio;
  // stdio 明确写 'ignore' 的调用本来就不收输出，直接透传，不必建临时文件
  const wantOut = stdio !== 'ignore' && stdio !== 'inherit';
  let outFile, fd;
  if (wantOut) {
    outFile = path.join(os.tmpdir(), `exec-fd-${process.pid}-${++seq}.out`);
    fd = fs.openSync(outFile, 'w');
  }
  let r;
  try {
    r = cp.spawnSync(command, {
      shell: true,                       // 与 execSync 一致：交给 shell，引号转义由 Node 处理
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      maxBuffer: options.maxBuffer,
      stdio: wantOut ? ['ignore', fd, 'ignore'] : (stdio || 'ignore'),
    });
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
  }

  let out = '';
  if (wantOut) {
    try { out = fs.readFileSync(outFile, 'utf8'); } catch (_) {}
    try { fs.unlinkSync(outFile); } catch (_) {}
  }

  if (r.error) throw r.error;
  if (typeof r.status === 'number' && r.status !== 0) {
    const err = new Error(`Command failed: ${command}`);
    err.status = r.status;
    err.stdout = out;
    err.stderr = '';
    throw err;
  }
  return options.encoding ? out : Buffer.from(out);
}

// ------------------------------------------------------------------
// execFileSync 版兜底（0924 下午补）
//
// 【为什么补】open-platform.js 用 execFileSync('powershell', …) 做两件事：
//   ① 取实例清单（list-chrome-instances.ps1）② WMI 脱离进程树拉起 Chrome。
//   沙箱里这两处都报 `spawnSync powershell EBUSY` ⇒ ① 归属/无头判定跳过
//   ② WMI 拉起失败退回「管线方式」，而管线方式由短生命周期父进程直拉，
//   **命令一结束 Chrome 就被回收**（实测：端口 9450 在命令内 LISTENING、
//   命令返回后立刻 ECONNREFUSED）⇒ 人工谁也看不到窗口。
//
// 【语义】与原版一致：不用 shell、args 数组原样传（中文 profile 路径无损）、
//   非零退出抛错、encoding 决定 string/Buffer、timeout/cwd/env/maxBuffer 透传。
function execFileSync(file, args, options) {
  try {
    return cp.execFileSync(file, args, options);
  } catch (e) {
    if (e && e.code === 'EBUSY') return execFileSyncViaFile(file, args || [], options || {});
    throw e;
  }
}

function execFileSyncViaFile(file, args, options) {
  const stdio = options.stdio;
  const wantOut = stdio !== 'ignore' && stdio !== 'inherit';
  let outFile, fd;
  if (wantOut) {
    outFile = path.join(os.tmpdir(), `execfile-fd-${process.pid}-${++seq}.out`);
    fd = fs.openSync(outFile, 'w');
  }
  let r;
  try {
    r = cp.spawnSync(file, args, {
      shell: false,                      // 与 execFileSync 一致：不走 shell，参数数组直传
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      maxBuffer: options.maxBuffer,
      timeout: options.timeout,          // 超时由 spawnSync 处置（r.error=ETIMEDOUT）
      stdio: wantOut ? ['ignore', fd, 'ignore'] : (stdio || 'ignore'),
    });
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
  }

  let out = '';
  if (wantOut) {
    try { out = fs.readFileSync(outFile, 'utf8'); } catch (_) {}
    try { fs.unlinkSync(outFile); } catch (_) {}
  }

  if (r.error) throw r.error;
  if (typeof r.status === 'number' && r.status !== 0) {
    const err = new Error(`Command failed: ${file} ${args.join(' ')}`);
    err.status = r.status;
    err.stdout = out;
    err.stderr = '';
    throw err;
  }
  return options.encoding ? out : Buffer.from(out);
}

module.exports = { execSync, execSyncViaFile, execFileSync, execFileSyncViaFile };
