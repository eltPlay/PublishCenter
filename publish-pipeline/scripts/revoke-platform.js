#!/usr/bin/env node
// scripts/revoke-platform.js —— 取消某企业某平台的授权（清授权态 + 删该平台 profile）
//
// 用途：切换账号 / 收回测试账号时用。9876 页面**没有**「取消授权」按钮（只有「授权/重新授权」），
//       服务端也没有对应路由，所以取消授权只能走数据层，本脚本把它固化成一步。
//       典型场景：先用测试号验证链路，验完把测试号收回（0912 视频号个人号即此流程）。
//
// 用法：node scripts/revoke-platform.js <企业名> <平台id> [--apply]
//   默认 dry-run：只打印将要做什么；--apply 才真正执行（写授权态 + 删 profile 目录）。
//   平台 id 必须存在于 auth-manager/platforms.js（防手滑删掉任意目录）。
//   删 profile 前会检查没有 chrome 进程占用（占用时 Windows 删不掉，会报 EPERM）。
//
// ⚠ profile 目录删掉=该平台登录态不可恢复，需重新扫码/登录授权才对（这是「取消授权」的本意）。

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const store = require(path.join(ROOT, 'auth-manager', 'store.js'));
const platformsCfg = require(path.join(ROOT, 'auth-manager', 'platforms.js'));

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const pos = args.filter((a) => !a.startsWith('--'));
const [ent, plat] = pos;

if (!ent || !plat) {
  console.log('用法: node scripts/revoke-platform.js <企业名> <平台id> [--apply]');
  console.log('平台 id: ' + Object.keys(platformsCfg).join(' / '));
  process.exit(1);
}

const ents = store.loadEnterprises();
const entList = Array.isArray(ents) ? ents : (ents.list || []);
const names = entList.map((e) => (typeof e === 'string' ? e : e.name));
if (!names.includes(ent)) {
  console.error('❌ 企业不存在: ' + ent + '（现有: ' + names.join(' / ') + '）');
  process.exit(1);
}
if (!platformsCfg[plat]) {
  console.error('❌ 平台 id 不存在: ' + plat + '（现有: ' + Object.keys(platformsCfg).join(' / ') + '）');
  process.exit(1);
}

const before = store.loadState(ent)[plat] || null;
const pdir = store.profileDir(ent, plat);
const exists = fs.existsSync(pdir);

console.log('[取消授权] ' + ent + ' / ' + plat + '（' + platformsCfg[plat].label + '）');
console.log('  当前授权态 : ' + JSON.stringify(before));
console.log('  profile    : ' + pdir + (exists ? '（存在）' : '（不存在，无需删）'));

let busy = '';
try {
  busy = execSync(
    'powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'chrome.exe\'\\" | Where-Object { $_.CommandLine -like \'*' + pdir.replace(/\\/g, '\\\\') + '*\' } | Select-Object -ExpandProperty ProcessId"',
    { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }
  ).trim();
} catch (e) { /* 查不到就当没占用 */ }
if (busy) {
  console.error('⚠ 有 chrome 进程正占用该 profile（pid ' + busy.replace(/\s+/g, ',') + '），先关掉再跑（否则删不掉）');
  process.exit(2);
}

if (!APPLY) {
  console.log('  [dry-run] 将要: 授权态写为 unauthorized, 并删除上面的 profile 目录');
  console.log('  确认后加 --apply 执行。');
  process.exit(0);
}

store.setPlatformState(ent, plat, { status: 'unauthorized', err: null, url: null, lastCheck: null });
console.log('  授权态已写为 : ' + JSON.stringify(store.loadState(ent)[plat] || null));
if (exists) {
  fs.rmSync(pdir, { recursive: true, force: true });
  console.log('  profile 删除 : ' + (fs.existsSync(pdir) ? '❌ 仍有残留' : '✅ 已删除'));
}
console.log('✅ 完成。该平台如需再用，请到 9876 重新授权。');
