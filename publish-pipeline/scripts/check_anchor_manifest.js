// check_anchor_manifest.js —— 判据清单试点门（1211）：判据外置后守住四道断言
//
// 背景：规范册「现行主体长行」把判据(函数名/数值/脚本)与多轮沿革缠在一句里，
//   check_stale_claims 只能整行豁免。试点把判据抽成 publish-pipeline/references/anchor-manifest.json，
//   正文只留结论+作废标记+附录指针。本门验清单与正文/源码/附录没有各写各的。
//
// 判据（登记表＝publish-pipeline/references/anchor-manifest.json）：
//   A1 判据存在：每条 anchors.symbols 必须能在 sources 某文件里 grep 到（符号漂了＝清单指空）
//   A2 真值一致：anchors.values 的数值必须与源码里 `NAME = <值>` 的字面赋值一致
//   A3 沿革可达：appendixSection 必须在 appendix 文件里逐字出现，且该节非空
//   A4 作废不越界：superseded 的作废标记词必须至少一个留在正文（stale 豁免锚没丢）
//   A5 一处正文：current 签名串在 canon 逐字出现；且不在其它规则面 .md 出现（防第二份结论）
// 用法：
//   node check_anchor_manifest.js                # 体检
//   node check_anchor_manifest.js --selftest      # 夹具证明每条判据能红
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const MANIFEST_REL = 'publish-pipeline/references/anchor-manifest.json';

function readRel(root, rel) {
  try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch (_) { return null; }
}
function walk(dir, root, out) {
  out = out || [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if (e.isDirectory()) {
      if (!/node_modules|\.git|_archive|__pycache__|临时文件/.test(rel)) walk(full, root, out);
      continue;
    }
    if (/\.md$/i.test(e.name)) out.push(rel);
  }
  return out;
}

function run(root, reg) {
  const reds = [];
  const notes = [];
  // 规则面 .md 清单（判 A5 第二份正文用）
  const face = [];
  for (const d of ['规范', '产物库/文档/Agent记忆库', '.workbuddy/skills']) {
    const full = path.join(root, d);
    if (fs.existsSync(full)) walk(full, root, face);
  }
  if (fs.existsSync(path.join(root, 'AGENTS.md'))) face.push('AGENTS.md');

  for (const en of reg.entries || []) {
    const canonTxt = readRel(root, en.canon);
    if (canonTxt === null) { reds.push(`A0 ${en.id} 正文文件不存在：${en.canon}`); continue; }

    // A1 判据存在
    const srcTexts = (en.sources || []).map((s) => ({ rel: s, txt: readRel(root, s) }));
    const missingSrc = srcTexts.filter((x) => x.txt === null);
    if (missingSrc.length) reds.push(`A1 ${en.id} 取证源码不存在：${missingSrc.map((x) => x.rel).join('、')}`);
    const srcBlob = srcTexts.map((x) => x.txt || '').join('\n');
    for (const sym of (en.anchors && en.anchors.symbols) || []) {
      if (!srcBlob.includes(sym)) reds.push(`A1 ${en.id} 判据符号在源码里 grep 不到：${sym}`);
    }

    // A2 真值一致
    for (const [name, val] of Object.entries((en.anchors && en.anchors.values) || {})) {
      const re = new RegExp('\\b' + name + '\\s*=\\s*' + val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b');
      if (!re.test(srcBlob)) {
        const m = srcBlob.match(new RegExp('\\b' + name + '\\s*=\\s*([^\\s\\n]+)'));
        reds.push(`A2 ${en.id} 常量真值与源码不一致：${name} 清单=${val} 源码=${m ? m[1] : '未找到赋值'}`);
      }
    }

    // A3 沿革可达
    const appTxt = readRel(root, en.appendix);
    if (appTxt === null) reds.push(`A3 ${en.id} 附录文件不存在：${en.appendix}`);
    else {
      if (!appTxt.includes(en.appendixSection)) reds.push(`A3 ${en.id} 附录小节标题逐字 0 命中：${en.appendixSection}`);
      else {
        const at = appTxt.indexOf(en.appendixSection);
        const tail = appTxt.slice(at + en.appendixSection.length, at + en.appendixSection.length + 400);
        if (tail.replace(/\s/g, '').length < 200) reds.push(`A3 ${en.id} 附录小节是空的（全文没搬进来）`);
      }
    }

    // A4 作废不越界：正文must保留至少一个作废标记词
    const marks = (en.superseded || []).filter((s) => canonTxt.includes(s));
    if (!marks.length) reds.push(`A4 ${en.id} 正文里找不到任何作废标记词（stale 豁免锚丢了），清单登记：${(en.superseded || []).join('、')}`);
    else notes.push(`${en.id} 正文作废标记保留 ${marks.length} 处`);

    // A5 一处正文
    const sig = en.current;
    if (sig && !canonTxt.includes(sig)) reds.push(`A5 ${en.id} 现行结论签名串在正文里 0 命中（结论被删/改漂了）`);
    for (const rel of face) {
      if (rel === en.canon) continue;
      const t = readRel(root, rel);
      if (t && sig && t.includes(sig)) reds.push(`A5 ${en.id} 出现第二份正文：${rel}`);
    }
  }
  return { reds, notes, faceN: face.length };
}

function selftest() {
  const tmp = path.join(ROOT, '临时文件', 'anchor_manifest_selftest');
  const fsx = (rel, txt) => { const p = path.join(tmp, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, txt, 'utf8'); };
  const rm = () => fs.rmSync(tmp, { recursive: true, force: true });
  const reg = () => ({
    entries: [{
      id: 'SPEC-TEST-1', canon: '规范/甲.md',
      current: '结论甲：函数 foo 兜住静默失效',
      anchors: { symbols: ['foo'], values: { MAX_N: '3' } },
      sources: ['lib/a.py'],
      appendix: '产物库/附录.md', appendixSection: '## 正文行 1',
      superseded: ['作废']
    }]
  });
  const clean = () => {
    rm();
    fsx('规范/甲.md', '# 甲\n\n结论甲：函数 foo 兜住静默失效。旧口径作废，见附录「正文行 1」。\n');
    fsx('lib/a.py', 'MAX_N = 3\ndef foo():\n    pass\n');
    fsx('产物库/附录.md', '# 附录\n\n## 正文行 1\n\n' + ('取证全文'.repeat(80)) + '\n');
  };
  const cases = [];
  const check = (name, mutate, want) => {
    clean(); if (mutate) mutate();
    const r = run(tmp, reg());
    const hit = r.reds.some((x) => x.startsWith(want + ' '));
    cases.push([name, want === 'ZZZ' ? (r.reds.length === 0) : hit, r.reds.slice(0, 1).join('').slice(0, 90)]);
  };
  check('绿：清单与正文/源码/附录一致', null, 'ZZZ');
  check('A0 正文文件丢失', () => fs.rmSync(path.join(tmp, '规范/甲.md')), 'A0');
  check('A1 判据符号漂了', () => fsx('lib/a.py', 'MAX_N = 3\ndef bar():\n    pass\n'), 'A1');
  check('A2 常量真值与源码不符', () => fsx('lib/a.py', 'MAX_N = 9\ndef foo():\n    pass\n'), 'A2');
  check('A3 附录小节缺失', () => fsx('产物库/附录.md', '# 附录\n\n别的内容\n'), 'A3');
  check('A3 附录小节空壳', () => fsx('产物库/附录.md', '# 附录\n\n## 正文行 1\n\n短\n'), 'A3');
  check('A4 作废标记丢失', () => fsx('规范/甲.md', '# 甲\n\n结论甲：函数 foo 兜住静默失效。见附录「正文行 1」。\n'), 'A4');
  check('A5 结论签名串漂了', () => fsx('规范/甲.md', '# 甲\n\n别的结论。旧口径作废，见附录「正文行 1」。\n'), 'A5');
  check('A5 第二份正文', () => fsx('规范/乙.md', '结论甲：函数 foo 兜住静默失效\n'), 'A5');
  let fail = 0;
  for (const [name, ok, detail] of cases) {
    if (!ok) fail++;
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${!ok && detail ? ' — ' + detail : ''}`);
  }
  rm();
  console.log(`\n自检 ${cases.length - fail}/${cases.length} 通过`);
  return fail ? 1 : 0;
}

function main() {
  if (process.argv.includes('--selftest')) process.exit(selftest());
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const r = run(ROOT, reg);
  console.log(`判据清单：${(reg.entries || []).length} 条登记，规则面 ${r.faceN} 个 .md`);
  for (const n of r.notes) console.log('  · ' + n);
  for (const x of r.reds) console.log('  ❌ ' + x);
  if (r.reds.length) { console.log(`\n结果：${r.reds.length} 项判负`); process.exit(1); }
  console.log('\n✅ 判据清单四道断言全过');
}
main();
