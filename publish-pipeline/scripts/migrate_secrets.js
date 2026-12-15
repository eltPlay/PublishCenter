#!/usr/bin/env node
'use strict';
// migrate_secrets.js —— 把 1-2 个低风险凭据搬进 DPAPI 仓库（1202 首批）
//
// 原则：只读旧明文、只写密文；不打印值；旧明文文件保留不删，读取模块仍可回退。
// 复用 publish-pipeline/lib/secrets.js 的读取顺序（环境变量 → DPAPI → 旧明文）。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\migrate_secrets.js
// 输出：键名 + 字符数 + 密文字节数；不输出任何凭据值。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const secrets = require('../lib/secrets');

const WS = path.resolve(__dirname, '..', '..');
const DPAPI = path.join(WS, '工具脚本', 'dpapi.ps1');
const STORE = secrets.STORE;

function readJson(rel) {
  const p = path.join(WS, rel);
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

const sources = [
  {
    key: 'sites.official-site.password',
    file: 'publish-pipeline/sites/official-site/config.json',
    pick: (o) => o && o.password,
  },
  {
    key: 'geo.ouyasi_site.pass',
    file: '.workbuddy/skills/geo-article-publish/references/example_f_site_account.json',
    pick: (o) => o && o.pass,
  },
];

function main() {
  fs.mkdirSync(secrets.SECRETS_DIR, { recursive: true });
  let existing = {};
  if (fs.existsSync(STORE)) {
    existing = secrets.readStore() || {};
    console.log('已有 DPAPI 仓库：保留现有键，更新本次两个键');
  } else {
    console.log('新建 DPAPI 仓库');
  }
  const payload = Object.assign({}, existing);
  for (const s of sources) {
    const obj = readJson(s.file);
    const v = obj ? s.pick(obj) : null;
    if (typeof v === 'string' && v.length > 0) {
      payload[s.key] = v;
      console.log(`读取 ${s.file} -> ${s.key}（${v.length} 字符）`);
    } else {
      console.log(`跳过 ${s.file}（文件缺失或字段为空）`);
    }
  }
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const b64 = plain.toString('base64');
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', DPAPI,
    '-Action', 'protect', '-FromStdIn', '-OutPath', STORE,
  ], { input: b64, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) {
    console.error('DPAPI 加密失败：' + String((r.stderr || r.stdout || '')).trim().slice(0, 200));
    process.exit(1);
  }
  const st = fs.statSync(STORE);
  console.log(`已写入 ${path.relative(WS, STORE)}（${st.size} 字节，${Object.keys(payload).length} 个键）`);
  console.log('旧明文文件未改动；读取顺序：环境变量 → DPAPI → 旧明文。');
}

main();