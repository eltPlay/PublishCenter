// lib/ps1-encoding.js —— `.ps1` 编码判据的**唯一实现**（1102 F5 收口）
//
// 为什么要有：PS 5.1 按**控制台代码页**读 `.ps1` 源码（本机 936/GBK），文件里出现中文字面量
// 却没带 UTF-8 BOM 时，中文字节会被按 GBK 解坏——轻则注释变乱码，重则**语法错误**：
//   0923 同一坑连踩两次（mirror 脚本直接解析失败、push 脚本只是那几个字节恰好没吃掉引号，属运气）；
//   1102 实测 `工具脚本/meshcentral-quality-default/patch_meshcentral_quality_default.ps1`
//   解析 errors=1、`工具脚本/opencode-package/deploy/setup.ps1` errors=5，两个都在子目录里。
//
// 判据只有一条：**含非 ASCII 字节 ⇒ 必须带 UTF-8 BOM**（纯 ASCII 两可）。
//
// ⚠ 扫描必须**递归**：1102 之前 selfcheck 只 `readdirSync` 第一层，工具脚本/ 的子目录整个没看过，
//   于是那句「.ps1 编码安全」的绿实际是「两层目录里的安全」。判据与扫描面都收在这一个文件，
//   selfcheck 与夹具（scripts/test-ps1-encoding.js）跑同一份实现，免得两边各写一遍必然漂。
const fs = require('fs');
const path = require('path');

// 不扫的目录：不是我们发出去的脚本（node_modules/_archive/runtime）、或是产物与无关目录。
// ⚠ 别为了「让门禁变绿」往这里加业务目录——那等于把扫描面缩回去，正是本文件要堵的洞。
const SKIP_DIRS = new Set(['node_modules', '_archive', 'runtime', '临时文件', '__pycache__', '.git']);

const BOM = Buffer.from([0xEF, 0xBB, 0xBF]);

/** 一个文件是不是「含非 ASCII 且没 BOM」 */
function isBad(buf) {
  const nonAscii = /[^\x00-\x7F]/.test(buf.toString('latin1'));
  const bom = buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
  return nonAscii && !bom;
}

/**
 * 递归扫 .ps1 编码。
 * @param {string[]|string} dirs 扫描根（不存在会被记进 missing，不当「没有违规」）
 * @param {{maxDepth?:number, root?:string}} [opts] root 只影响返回路径的相对基准
 * @returns {{scanned:number, bad:string[], missing:string[], errors:string[]}}
 */
function scan(dirs, opts = {}) {
  const root = opts.root || process.cwd();
  const maxDepth = Number.isInteger(opts.maxDepth) ? opts.maxDepth : 4;
  const list = Array.isArray(dirs) ? dirs : [dirs];
  const out = { scanned: 0, bad: [], missing: [], errors: [] };
  const walk = (dir, depth) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { out.errors.push(path.relative(root, dir) + '：' + (e.code || e.message)); return; }
    for (const ent of ents) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (depth < maxDepth && !SKIP_DIRS.has(ent.name)) walk(p, depth + 1); continue; }
      if (!ent.name.toLowerCase().endsWith('.ps1')) continue;
      out.scanned++;
      let buf;
      try { buf = fs.readFileSync(p); }
      catch (e) { out.errors.push(path.relative(root, p) + '：' + (e.code || e.message)); continue; }
      if (isBad(buf)) out.bad.push(path.relative(root, p));
    }
  };
  for (const d of list) {
    if (!fs.existsSync(d)) { out.missing.push(path.relative(root, d)); continue; }
    walk(d, 0);
  }
  return out;
}

module.exports = { scan, isBad, SKIP_DIRS, BOM };
