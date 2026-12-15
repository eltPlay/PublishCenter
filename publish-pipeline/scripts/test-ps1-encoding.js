// test-ps1-encoding.js —— 1102 F5 回归测试：`.ps1` 编码门禁必须**递归**
//
// 为什么要有：这条门禁原来只 readdirSync 第一层。全仓 8 个「含中文、没 BOM」的 .ps1 全在
// 工具脚本/ 的子目录里，其中 2 个用 PowerShell 5.1 解析直接报错（errors=1 / errors=5）——
// 而 selfcheck 那句「.ps1 编码安全」一直是绿的，因为它没往下走第二层。
//
// 夹具用临时树造三种位置：根、子目录、子目录的子目录（另加两个反例：纯 ASCII 无 BOM 应该放过、
// _archive 里的坏文件应该跳过），证明判据既**看得见子目录**、也不把正常文件判红。
//
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-ps1-encoding.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const enc = require(path.join(__dirname, '..', 'lib', 'ps1-encoding.js'));

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ps1enc-'));
const w = (rel, text) => {
  const f = path.join(TMP, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text, 'utf8');
};
const wBom = (rel, text) => {
  const f = path.join(TMP, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, Buffer.concat([enc.BOM, Buffer.from(text, 'utf8')]));
};

try {
  w('top-bad.ps1', '# 中文注释\nWrite-Output 1\n');                    // 根层：坏
  w('sub/mid-bad.ps1', '# 中文注释\nWrite-Output 2\n');                // 子目录：坏（旧实现看不见这一层之后）
  w('sub/deep/deep-bad.ps1', '# 中文注释\nWrite-Output 3\n');          // 两层：坏
  wBom('sub/good-bom.ps1', '# 中文注释\nWrite-Output 4\n');            // 子目录：带 BOM → 放过
  w('ascii-ok.ps1', 'Write-Output 5\n');                               // 纯 ASCII 无 BOM → 放过
  w('_archive/old-bad.ps1', '# 中文注释\nWrite-Output 6\n');           // 跳过目录 → 不报
  w('not-a-script.psm1', '# 中文注释\n');                              // 不是 .ps1 → 不扫

  const r = enc.scan([TMP], { root: TMP });
  const norm = (x) => x.split(path.sep).join('/');
  const bad = r.bad.map(norm).sort();

  assert('根层的坏文件能查到', bad.includes('top-bad.ps1'), bad);
  assert('子目录的坏文件能查到（旧实现只扫第一层 ⇒ 这里是绿的）', bad.includes('sub/mid-bad.ps1'), bad);
  assert('两层子目录的坏文件也能查到', bad.includes('sub/deep/deep-bad.ps1'), bad);
  assert('带 BOM 的中文文件不判红', !bad.includes('sub/good-bom.ps1'), bad);
  assert('纯 ASCII 无 BOM 不判红', !bad.includes('ascii-ok.ps1'), bad);
  assert('_archive 里的坏文件不扫（不是发出去的脚本）', !bad.some((x) => x.startsWith('_archive/')), bad);
  assert('.psm1 不在扫描面', !bad.some((x) => x.endsWith('.psm1')), bad);
  assert('扫描计数＝5 个 .ps1（top/ascii/sub/good/deep；_archive 跳过）', r.scanned === 5, r.scanned);
  assert('坏文件正好 3 个（不多不少）', r.bad.length === 3, r.bad);

  const miss = enc.scan([path.join(TMP, 'no-such-dir')], { root: TMP });
  assert('扫描根不存在 ⇒ 记 missing，不当「没有违规」', miss.missing.length === 1 && miss.scanned === 0, miss);

  // isBad 的两条边界（不看目录，只看字节）
  assert('isBad：纯 ASCII ⇒ false', enc.isBad(Buffer.from('abc', 'utf8')) === false);
  assert('isBad：中文 + BOM ⇒ false', enc.isBad(Buffer.concat([enc.BOM, Buffer.from('中', 'utf8')])) === false);
  assert('isBad：中文无 BOM ⇒ true', enc.isBad(Buffer.from('中', 'utf8')) === true);
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
}

console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
