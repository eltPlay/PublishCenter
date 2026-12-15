// check_experience_canon.js —— 经验正本唯一性门禁（1201 立，用户口径：一条经验只留一份正文，其余皆指针）
//
// 为什么要它：AGENTS.md 早就写了「同一件事只允许有一处正文，其余要么是指针、要么是日志」，但这条**从来没有机器断言**。
//   1201 做示例企业B AI 信源表时抓到实物：`connectOverCDP` 后调 `browser.close()` 的语义在仓里写出过**两条互斥的定论**
//   （0921「只断连接不杀 Chrome」 vs 1127「会关掉整个实例、登录态全丢」），规则面提到它的文档 69 个。
//   两条不可能都对——实测三组实验证明 1127 是误归因。没有门禁时，这种矛盾只靠「谁正好翻到」被发现。
//
// 判据（登记表＝publish-pipeline/references/experience-canon.json，制度与豁免见 规范/经验正本/README.md）：
//   R1 正本文件不存在                          → 红
//   R2 登记表有条目但正本里找不到 `## <id>` 节  → 红（正文被删/改了条目号）
//   R3 签名串在正本里找不到                    → 红（签名漂了＝门禁在验别的东西）
//   R4 签名串出现在别的 .md（非正本）          → 红（**第二份正文**，就是要防的漂移）
//   R5/R6 指针文件缺失或没真指到正本           → 红（登记了却没人指路＝按目录找不到）
//   R7 正本册里有未登记 / 不以条目号开头的 `## ` 节 → 红（正文堆在册里但账上没有）
//   R8 AGENTS.md 不提 规范/经验正本            → 红（会话没有入口）
//   ℹ 提示：规则面 .md 少于 30 个 → 扫描面可能选错（静默失效形状）
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\check_experience_canon.js              # 体检
//   runtime\node\node.exe publish-pipeline\scripts\check_experience_canon.js --selftest   # 夹具证明每条判据都能红
//   runtime\node\node.exe publish-pipeline\scripts\check_experience_canon.js --where "表述" # 反查这句写在哪些文件
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const REG_REL = 'publish-pipeline/references/experience-canon.json';
const cache = new Map();

function readRel(root, rel) {
  const k = root + '|' + rel;
  if (!cache.has(k)) {
    let t = null;
    try { t = fs.readFileSync(path.join(root, rel), 'utf8'); } catch (_) { t = null; }
    cache.set(k, t);
  }
  return cache.get(k);
}

function walk(dir, root, out) {
  out = out || [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if (e.isDirectory()) { if (!/node_modules|\.git|_archive|_归档/.test(rel)) walk(full, root, out); continue; }
    out.push(rel);
  }
  return out;
}

/** 规则面的 .md 清单（代码注释属实现位，由 check-script-browser-cleanup.js 那类门禁管，不在这里判重） */
function mdList(root, reg) {
  const files = new Set();
  for (const item of reg.scanDirs) {
    const full = path.join(root, item);
    if (!fs.existsSync(full)) continue;
    if (fs.statSync(full).isDirectory()) walk(full, root).filter((f) => /\.md$/i.test(f)).forEach((f) => files.add(f));
    else if (/\.md$/i.test(item)) files.add(item);
  }
  const ex = (reg.exclude || []).map((x) => String(x).replace(/^\//, ''));
  const canonPrefix = reg.canonDir.replace(/\/$/, '') + '/';
  return [...files].sort().filter((rel) => {
    if (rel.includes('CHANGELOG')) return false;
    if (ex.some((x) => rel.includes(x))) return false;
    if (rel.startsWith(canonPrefix)) return false;   // 正本是「那一份」，不进判重面
    return true;
  });
}

function canonFiles(reg, root) {
  const prefix = reg.canonDir.replace(/\/$/, '') + '/';
  const out = [];
  const dir = path.join(root || ROOT, reg.canonDir);
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() && /\.md$/i.test(e.name)) out.push(prefix + e.name);
  }
  return out.sort();
}

function hasAnchor(txt, id) {
  // 锚点允许是任意级标题（`## E1 ...` 或 `### W1 ...`）或表格行首列（`| 8 |`）——
  // 正本位可能是一本既有规范册（它自称唯一正文，就不该为迁就门禁再搬一次家）。
  return new RegExp('^#{2,6}\\s+' + id + '\\b', 'm').test(txt) || new RegExp('^\\|\\s*' + id + '\\s*\\|', 'm').test(txt);
}

function run(root, reg) {
  const reds = [];
  const notes = [];
  const dupFace = mdList(root, reg).map((rel) => ({ rel, txt: readRel(root, rel) || '' }));
  // 正本册之间也算判重面：两条经验写在两个正本文件里，同样是「两处正文」
  const canonDocs = canonFiles(reg, root).map((rel) => ({ rel, txt: readRel(root, rel) || '' }));
  const face = dupFace.concat(canonDocs);
  if (dupFace.length < 30) notes.push(`规则面只有 ${dupFace.length} 个 .md（预期 ≥30），扫描面可能选错或 规范/ 不在`);

  const agents = readRel(root, 'AGENTS.md') || '';
  if (!agents.includes(reg.canonDir)) reds.push('R8 AGENTS.md 没提 ' + reg.canonDir + '（每次会话找不到入口）');

  for (const en of reg.entries) {
    const canonTxt = readRel(root, en.canon);
    if (canonTxt === null) { reds.push(`R1 ${en.id} 正本文件不存在：${en.canon}`); continue; }
    if (!hasAnchor(canonTxt, en.id)) {
      reds.push(`R2 ${en.id} 在正本里找不到「## ${en.id}」这一节（正文被删或改了条目号）：${en.canon}`);
    }
    for (const sig of en.signatures) {
      if (!canonTxt.includes(sig)) reds.push(`R3 ${en.id} 的签名串不在正本里（签名漂了）：「${sig.slice(0, 40)}」`);
      for (const d of face) {
        if (d.rel === en.canon) continue;
        if (!d.txt.includes(sig)) continue;
        const line = d.txt.split(/\r?\n/).findIndex((l) => l.includes(sig)) + 1;
        const tag = dupFace.includes(d) ? '规则面' : '另一本正本';
        reds.push(`R4 ${en.id} 出现第二份正文（${tag}）：${d.rel}:${line} 「${sig.slice(0, 44)}」`);
      }
    }
    for (const p of en.pointers || []) {
      const t = readRel(root, p);
      if (t === null) { reds.push(`R5 ${en.id} 的指针文件不存在：${p}`); continue; }
      const base = path.basename(en.canon, '.md');
      const ok = t.includes(en.canon) || t.includes(base) || hasAnchor(t, en.id);
      if (!ok) reds.push(`R6 ${en.id} 的指针没真指到正本（既无路径也无条目号）：${p}`);
    }
  }

  const ignore = (reg.ignoreSectionsIn || []).map((x) => x.replace(/^\//, ''));
  for (const rel of canonFiles(reg, root)) {
    if (ignore.some((x) => rel.includes(x))) continue;
    for (const m of (readRel(root, rel) || '').matchAll(/^## (\S+)([^\n]*)/gm)) {
      const id = m[1];
      if (!/^[A-Z]{1,2}\d+$/.test(id)) { reds.push(`R7 正本节名不以条目号开头，登记表认领不了：${rel}「${m[0].slice(0, 40)}」`); continue; }
      if (!reg.entries.some((e) => e.id === id)) reds.push(`R7 正本里的 ${id} 没进登记表（${rel}）＝正文有、账上没有`);
      else if (!hasAnchor(readRel(root, rel) || '', id)) reds.push(`R7 ${id} 登记了却在锚点文件里找不到（标题或表行都不匹配）：${rel}`);
    }
  }
  return { reds, notes, docs: dupFace.length, entries: reg.entries.length };
}

// ---------- 自检：夹具证明每条判据都能红（也证明绿的时候真绿） ----------
function selftest() {
  const tmp = path.join(ROOT, '临时文件', 'experience_canon_selftest');
  const mk = (rel, txt) => { const p = path.join(tmp, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, txt, 'utf8'); };
  const canonBody = '# 册\n\n**本册目录**：E1 甲结论\n\n## E1 甲结论\n\n定论：只断连接不杀 Chrome，父进程退出实例仍在。\n';
  const reg = () => ({
    canonDir: '规范/经验正本',
    scanDirs: ['AGENTS.md', '规范'],
    exclude: [],
    ignoreSectionsIn: [],
    entries: [{ id: 'E1', title: '甲结论', canon: '规范/经验正本/甲册.md', signatures: ['只断连接不杀 Chrome'], pointers: ['规范/乙册.md'] }],
  });
  const clean = () => {
    cache.clear();
    fs.rmSync(tmp, { recursive: true, force: true });
    mk('AGENTS.md', '# x\n\n经验正本在 规范/经验正本/，门禁 check_experience_canon.js\n');
    mk('规范/经验正本/甲册.md', canonBody);
    mk('规范/乙册.md', '# 乙\n\n甲结论的正本见 规范/经验正本/甲册.md 的 E1。\n');
  };

  const cases = [];
  const check = (name, mutate, want) => {
    clean(); if (mutate) mutate();
    const r = run(tmp, reg());
    const hit = r.reds.some((x) => x.startsWith(want + ' '));
    cases.push([name, want === 'ZZZ' ? r.reds.length === 0 : hit, r.reds.slice(0, 2).join(' / ').slice(0, 110)]);
  };
  check('绿：一处正文＋一处指针', null, 'ZZZ');
  check('R1 正本丢失', () => fs.rmSync(path.join(tmp, '规范/经验正本/甲册.md')), 'R1');
  check('R2 节被删', () => mk('规范/经验正本/甲册.md', '# 册\n\n正文没了\n'), 'R2');
  check('R3 签名漂了', () => mk('规范/经验正本/甲册.md', canonBody.replace('只断连接不杀 Chrome', '换了个说法')), 'R3');
  check('R4 第二份正文', () => mk('规范/丙册.md', '# 丙\n\n这里把定论抄了一遍：只断连接不杀 Chrome。\n'), 'R4');
  check('R4 正本之间互相抄', () => mk('规范/经验正本/丙册.md', '# 丙\n\n另一本正本也抄了一遍：只断连接不杀 Chrome。\n'), 'R4');
  check('R5 指针文件没了', () => fs.rmSync(path.join(tmp, '规范/乙册.md')), 'R5');
  check('R6 指针没指路', () => mk('规范/乙册.md', '# 乙\n\n这段只说「见别处」，没路径也没条目号。\n'), 'R6');
  check('R7 有节没登记', () => mk('规范/经验正本/甲册.md', canonBody + '\n## E9 冒出来的节\n\n内容\n'), 'R7');
  check('R7 节名不像条目号', () => mk('规范/经验正本/甲册.md', canonBody + '\n## 随便起的名字\n\n内容\n'), 'R7');
  check('R8 AGENTS 无入口', () => mk('AGENTS.md', '# x\n\n什么都没提\n'), 'R8');

  // ℹ 扫描面太小：把 scanDirs 指到不存在的目录
  clean();
  const rSmall = run(tmp, { ...reg(), scanDirs: ['不存在的目录'] });
  cases.push(['ℹ 扫描面空转要出提示', rSmall.notes.length > 0, rSmall.notes.join(' / ').slice(0, 110)]);

  let fail = 0;
  for (const [name, ok, detail] of cases) {
    if (!ok) fail++;
    console.log(`${ok ? '✅' : '❌'} ${name}${!ok && detail ? ' — ' + detail : ''}`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n自检 ${cases.length - fail}/${cases.length} 通过`);
  return fail ? 1 : 0;
}

function main() {
  if (process.argv.includes('--selftest')) process.exit(selftest());
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, REG_REL), 'utf8'));
  const wi = process.argv.indexOf('--where');
  if (wi > 0 && process.argv[wi + 1]) {
    const phrase = process.argv[wi + 1];
    let n = 0;
    for (const rel of mdList(ROOT, reg).concat(canonFiles(reg))) {
      (readRel(ROOT, rel) || '').split(/\r?\n/).forEach((l, i) => {
        if (l.includes(phrase)) { console.log(`${rel}:${i + 1}: ${l.trim().slice(0, 150)}`); n++; }
      });
    }
    console.log(`\n「${phrase}」命中 ${n} 行（规则面 ${mdList(ROOT, reg).length} 个 .md＋正本册）`);
    return;
  }
  const r = run(ROOT, reg);
  console.log(`经验正本：${r.entries} 条登记，判重面 ${r.docs} 个 .md（日志、交付物、代码注释按制度不算正文位）`);
  for (const n of r.notes) console.log('ℹ  ' + n);
  for (const x of r.reds) console.log('❌ ' + x);
  if (r.reds.length) {
    console.log(`\n结果：${r.reds.length} 项判负——修法＝把重复正文搬进 ${reg.canonDir}/ 对应条目，原位改成一行指针（制度见 ${reg.canonDir}/README.md）`);
    process.exit(1);
  }
  console.log('✅ 一条经验一处正文，其余皆指针');
}

main();
