// check_book_toc.js —— `规范/*.md` 的「本册目录」覆盖率门禁（1014 新增）＋现行口径卡门禁（1103 新增：
//   大册缺卡判负／卡内旧术语裸用判负／卡内命令失真判负——卡是读者无条件信任的入口，三条都防「拿历史当现行」）
//
// 为什么要有：`规范/发布管线运维.md` 371 KB / 39 节，而册首目录只列 26 项 ⇒ 13 节**按目录不可达**。
//   后果不是难看，是烧上下文：会话找不到节就只能整册读或全册 grep（380 KB ≈ 20 万字符），
//   或者更糟——读错节。目录会腐烂是因为历次搬册/加节都没人回头核，**纯文本规则默认会被漏掉**，
//   所以这条做成门禁（AGENTS.md「规则必须可机器校验」）。
//
// 口径三件事必须一份实现（本文件），否则「生成器说全了、门禁说没全」会造出永久红灯：
//   · key()   —— 判重用（去 markdown 记号/空白、去「三、」编号前缀、截到首个括注、与 label() 同口径截 30 字）
//   · label() —— 往目录里写的短条目名（去括注、超 30 字截断）
//   · STUB    —— 别名锚点/导读/摘要/尾部导航这类**指针节**不要求进目录（它们不是正文，进目录反而误导）
//   · 认领    —— 目录项与实体节**一对一**（1102 F4：旧实现用集合比对，两节同键时一个条目就能
//                同时"覆盖"两节 ⇒ 发布管线运维.md 实测 14 节 / 13 项照样报 OK）
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\check_book_toc.js            # 体检：缺项/重复即判负
//   runtime\node\node.exe publish-pipeline\scripts\check_book_toc.js --fix      # 补齐目录行（幂等，只加不删）
//   runtime\node\node.exe publish-pipeline\scripts\check_book_toc.js --selftest # 夹具证明能红也能绿
// 退出码：0=齐备／1=有缺或有重复／2=扫描面读不到（规范/ 不在）
'use strict';
const fs = require('fs');
const path = require('path');
// 1103：卡内命令解析判据的唯一实现移入 lib/card-commands.js（check_doc_refs 的 AGENTS 体检同源共用，抄两份必漂）。
const { missingCommands } = require('../lib/card-commands');

const ROOT = path.resolve(__dirname, '..', '..');
// 1102 F4：补「导读」——它是搬运后留的导航指针（正文已拆成独立节），不是内容节。
//   不补就会要求目录里出现第二条同名前缀的条目，而 label() 去括注后两条一模一样，永远判重。
const STUB = /别名锚点|本节即正文|AGENTS\.md 摘要|尾部导航|导读/;
const TOC_MARK = '本册目录';
// 1103：超过 30 KB 的册子是“先读卡再按目录跳节”的高频入口；卡缺了，读者容易把历史取证当现行口径。
const CARD_MARK = '现行口径卡';
const CARD_MIN_BYTES = 30 * 1024;
// 1103：旧术语只许以「历史/兼容」身份出现在卡的同一行；现行入口一旦回退旧称，历史正文会跟着漂回。
const RETIRED_TERM_RE = /(客户机|内部机|WorkBuddy-|WorkbuddyWorkSpace)/;
const RETIRED_ALLOW_RE = /(历史旧称|旧称|旧名|兼容|退役|快照|不作现行值|已迁为|迁移前)/;
// 1103：口径卡里的命令必须真实——卡是读者无条件信任的入口，引用不存在的脚本比没卡更糟。
//   抽取与解析判据见 lib/card-commands.js（唯一实现）。

// 1102 F4：原来 `.slice(0, 8)` 只比前 8 个字——「一二三四五六七八甲」「一二三四五六七八乙」共用一把钥匙，
//   一个目录条目就能让两节同时算"已进目录"（真实碰撞已在 发布管线运维.md 的「发布管线速记」上发生）。
//   现在与 label() 同口径：去噪后**保留整串**，只在超过 label() 的 30 字截断线时同步截到 29（否则手写
//   长条目与自动生成的 29 字条目永远对不上，会造出另一种假红）。
const KEY_MAX = 30;
function key(t) {
  const s = String(t).replace(/[*`_\s「」]/g, '').replace(/^\s*[一二三四五六七八九十]+、/, '')
    .split(/[（(:：|｜—]/)[0];
  return s.length > KEY_MAX ? s.slice(0, KEY_MAX - 1) : s;
}
function label(t) {
  const s = String(t).replace(/[*`_]/g, '').trim().split('（')[0].replace(/\s+/g, ' ').trim();
  return s.length > 30 ? s.slice(0, 29) + '…' : s;
}

/** 册首「现行口径卡」行：只看第一个实体节之前，防止正文深处误命中。 */
function currentCardLines(a) {
  const firstSec = a.lines.findIndex((l) => /^## /.test(l));
  const head = firstSec < 0 ? a.lines.slice(0, 40) : a.lines.slice(0, firstSec);
  return head.filter((l) => /^>\s*\*\*现行口径卡/.test(l));
}
function hasCurrentCard(a) {
  return currentCardLines(a).length > 0;
}
function retiredTermHits(a) {
  return currentCardLines(a)
    .filter((l) => RETIRED_TERM_RE.test(l) && !RETIRED_ALLOW_RE.test(l))
    .map((l) => l.trim());
}

/** 一册的目录账：实体节清单 / 目录条目 / 缺哪些 / 重哪些 / 有没有目录行 */
function auditBook(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const NL = raw.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  const lines = raw.split(NL);
  const secs = lines.filter((l) => /^## /.test(l)).map((l) => l.slice(3).trim()).filter((t) => !STUB.test(t));
  const ti = lines.findIndex((l) => l.indexOf(TOC_MARK) >= 0 && l.indexOf('**') >= 0);
  const entries = ti >= 0
    ? lines[ti].split('：').slice(1).join('：').split('｜').map((x) => x.trim()).filter(Boolean)
    : [];
  const seen = new Map();
  entries.forEach((e) => { const k = key(e); seen.set(k, (seen.get(k) || 0) + 1); });
  const dup = [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k);
  // 1102 F4：一对一认领（拿掉「一个条目同时覆盖多节」的集合比对）。被认领的条目才算"正文里真有这一节"，
  //   没被任何节认领的＝正文已无（1015 的反向核对照旧，只是判据从集合换成配对数）。
  const missing = [];
  const used = new Set();
  secs.forEach((sec) => {
    const k = key(label(sec));
    if (!k) return;
    const i = entries.findIndex((e, j) => !used.has(j) && key(e) === k);
    if (i >= 0) used.add(i); else missing.push(label(sec));
  });
  const stale = entries.filter((e, i) => key(e) && !used.has(i));
  return { file, lines, NL, ti, entries, missing, stale, dup, sections: secs, secCount: secs.length, entryCount: entries.length };
}

// 1102 F4：递归。规范册允许二级分册（1015 起），而 `规范/发布管线/*.md` 这种落点旧实现**整个扫不到**——
//   门禁报「12 本册全绿」的同时，子目录里那本一页都没看过（「少一个扫描面＝静默失效」的老形状）。
function books(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(path.join(d, e.name)); continue; }
      if (e.name.endsWith('.md')) out.push(path.join(d, e.name));
    }
  };
  walk(dir);
  return out.sort();
}

function fix(a) {
  const want = a.sections.map((s) => label(s));                    // 正文里的实体节，按册内顺序
  // 1102 F4：与 auditBook 同一套一对一认领——两节同键时只留一个老条目，另一节按顺序补新条目
  const used = new Set();
  const matched = [];                                              // 每节一个：有没有老条目认领它
  a.sections.forEach((sec) => {
    const k = key(label(sec));
    const i = a.entries.findIndex((e, j) => !used.has(j) && key(e) === k);
    if (i >= 0) { used.add(i); matched.push(true); } else matched.push(false);
  });
  const kept = a.entries.filter((e, i) => used.has(i));            // 老写法语义上仍在的，原样留着
  const dropped = a.entries.filter((e, i) => !used.has(i));        // 正文已无 ⇒ 删
  const add = a.sections.filter((sec, i) => !matched[i]).map((sec) => label(sec));   // 缺的按节序补在末尾
  if (!add.length && !dropped.length) return null;
  const text = '**' + TOC_MARK + '**：' + kept.concat(add).join(' ｜ ');
  const ls = a.lines.slice();
  if (a.ti >= 0) {
    ls[a.ti] = text;
  } else {
    const first = ls.findIndex((l) => /^## /.test(l));
    let at = first < 0 ? ls.length : first;
    while (at > 0 && ls[at - 1].trim() === '') at--;
    ls.splice(at, 0, '', text, '');
  }
  fs.writeFileSync(a.file, ls.join(a.NL), 'utf8');
  return { add, dropped };
}

function run(dir, asFix) {
  if (!fs.existsSync(dir)) { console.error('[NG] 扫描面读不到：' + dir + ' —— 本次什么都没验'); return 2; }
  const scanRoot = path.resolve(dir, '..');
  let bad = 0, totalSecs = 0;
  for (const b of books(dir)) {
    const a = auditBook(b);
    totalSecs += a.secCount;
    const rel = path.relative(dir, b);                               // 1102 F4：递归后必须带子目录名，否则两本同名册分不清
    if (asFix) {
      const r = fix(a);
      console.log(r ? '修 ' + rel + '：+' + (r.add ? r.add.length : 0) + ' 项 / −' + (r.dropped ? r.dropped.length : 0) + ' 项'
        : '已覆盖 ' + rel + '（' + a.entries.length + ' 项）');
      continue;
    }
    const probs = [];
    if (a.ti < 0) probs.push('没有「**本册目录**」行');
    if (fs.statSync(b).size >= CARD_MIN_BYTES) {
      if (!hasCurrentCard(a)) {
        probs.push('正文超过 30 KB，但册首缺「现行口径卡」（先补一张：现在怎么做／去哪节／跑什么命令校验）');
      }
      const retiredHits = retiredTermHits(a);
      if (retiredHits.length) {
        probs.push('现行口径卡用了旧术语但没有历史/兼容标记：' + retiredHits[0].slice(0, 100));
      }
      const cmdMisses = missingCommands(scanRoot, currentCardLines(a));
      if (cmdMisses.length) {
        probs.push('现行口径卡引用了找不到的脚本：' + [...new Set(cmdMisses)].join(' / '));
      }
    }
    if (a.missing.length) probs.push('目录缺 ' + a.missing.length + ' 节：' + a.missing.join(' / '));
    if (a.stale.length) probs.push('目录里有条目在正文已不存在（节搬走了？改指目标册）：' + a.stale.join(' / '));
    if (a.dup.length) probs.push('目录有重复条目：' + a.dup.join(' / '));
    // 1102 F4：项数先对一遍。它抓的是「两节共用一个条目」这种**一对一认领之外的**计数缺口，
    //   比逐节比对更容易在日志里看懂（发布管线运维.md 那天就是 14 节 / 13 项报 OK）。
    if (a.entries.length < a.secCount) {
      probs.push('目录只有 ' + a.entries.length + ' 项 < 实体节 ' + a.secCount + ' 节（一个条目只算覆盖一节）');
    }
    if (probs.length) {
      bad++;
      console.log('  [NG] ' + rel + '（实体节 ' + a.secCount + '）—— ' + probs.join('；'));
    } else {
      console.log('  [OK] ' + rel + '：实体节 ' + a.secCount + ' 全部在目录里（' + a.entries.length + ' 项）');
    }
  }
  if (asFix) { console.log('已按现算补齐；再跑一次不带 --fix 复验'); return 0; }
  if (bad) {
    console.log('FAIL：' + bad + ' 本册的目录不覆盖自己的实体节（合计 ' + totalSecs + ' 节）'
      + '——补法＝`node publish-pipeline/scripts/check_book_toc.js --fix`（幂等，只加不删）；'
      + '新增节时忘了写目录，下一个会话就只能整册 grep');
    return 1;
  }
  console.log('OK：' + books(dir).length + ' 本册、' + totalSecs + ' 个实体节全部可从目录定位');
  return 0;
}

// ── 自测：干净夹具报绿、缺目录行/缺节/重复三种坏形各能红 ─────────────────────
function selfTest() {
  const os = require('os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'booktoc-'));
  let bad = 0;
  const chk = (name, cond) => { console.log((cond ? '  ✅ ' : '  ❌ ') + name); if (!cond) bad++; };
  try {
    fs.mkdirSync(path.join(root, 'good'), { recursive: true });
    fs.writeFileSync(path.join(root, 'good', 'A.md'),
      '# 册\n\n**本册目录**：一、甲节 ｜ 乙节\n\n## 一、甲节（说明）\n正文\n\n## 乙节\n正文\n');
    const okRun = run(path.join(root, 'good'), false);
    chk('干净夹具必须报绿（退出 0）', okRun === 0);

    fs.mkdirSync(path.join(root, 'miss'), { recursive: true });
    fs.writeFileSync(path.join(root, 'miss', 'A.md'),
      '# 册\n\n**本册目录**：甲节\n\n## 甲节\nx\n\n## 乙节没进目录\nx\n');
    chk('缺节必须判负', run(path.join(root, 'miss'), false) === 1);

    fs.mkdirSync(path.join(root, 'notoc'), { recursive: true });
    fs.writeFileSync(path.join(root, 'notoc', 'A.md'), '# 册\n\n## 甲节\nx\n');
    chk('整册没有目录行必须判负', run(path.join(root, 'notoc'), false) === 1);

    fs.mkdirSync(path.join(root, 'dup'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dup', 'A.md'),
      '# 册\n\n**本册目录**：甲节 ｜ 甲节\n\n## 甲节\nx\n');
    chk('目录条目重复必须判负', run(path.join(root, 'dup'), false) === 1);

    // --fix 幂等：补完再跑必须报绿，且第二次 --fix 不再改文件
    const bytes1 = fs.readFileSync(path.join(root, 'miss', 'A.md'), 'utf8');
    run(path.join(root, 'miss'), true);
    const bytes2 = fs.readFileSync(path.join(root, 'miss', 'A.md'), 'utf8');
    chk('--fix 后必须转绿', run(path.join(root, 'miss'), false) === 0);
    run(path.join(root, 'miss'), true);
    chk('--fix 幂等（第二次不再改）', fs.readFileSync(path.join(root, 'miss', 'A.md'), 'utf8') === bytes2
      && bytes1 !== bytes2);

    // 别名锚点/摘要类 stub 不要求进目录（否则会把搬册留下的指针节全判成缺项）
    fs.mkdirSync(path.join(root, 'stub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'stub', 'A.md'),
      '# 册\n\n**本册目录**：甲节\n\n## 甲节\nx\n\n## 甲节（别名锚点：旧节名检索位）\nx\n');
    // 1015：节搬走但目录没跟着删 ⇒ 「多余项」必须判负（分册之后目录不骗人靠这条）
    fs.mkdirSync(path.join(root, 'stale'), { recursive: true });
    fs.writeFileSync(path.join(root, 'stale', 'A.md'),
      '# 册\n\n**本册目录**：甲节 ｜ 乙节\n\n## 甲节\nx\n');   // 乙节已不在正文
    chk('目录有多余项（正文已无该节）必须判负', run(path.join(root, 'stale'), false) === 1);

    chk('别名锚点节不计入目录要求', run(path.join(root, 'stub'), false) === 0);

    // 1102 F4 ①：前 8 字相同、后面不同 —— 旧 key() 截 8 字会把乙节当成"已进目录"
    fs.mkdirSync(path.join(root, 'prefix'), { recursive: true });
    fs.writeFileSync(path.join(root, 'prefix', 'A.md'),
      '# 册\n\n**本册目录**：一二三四五六七八甲\n\n## 一二三四五六七八甲\nx\n\n## 一二三四五六七八乙\nx\n');
    chk('同前 8 字的两节只列一条 ⇒ 判负（旧实现报绿）', run(path.join(root, 'prefix'), false) === 1);

    // 1102 F4 ②：两节同名不同括注、目录只给一条 ⇒ 判负（发布管线运维.md 的真实形状）
    fs.mkdirSync(path.join(root, 'paren'), { recursive: true });
    fs.writeFileSync(path.join(root, 'paren', 'A.md'),
      '# 册\n\n**本册目录**：速记\n\n## 速记（甲）\nx\n\n## 速记（乙）\nx\n');
    chk('同名不同括注的两节只列一条 ⇒ 判负（一个条目不能顶两节）', run(path.join(root, 'paren'), false) === 1);

    // 1102 F4 ③：二级分册（子目录）必须在扫描面里
    fs.mkdirSync(path.join(root, 'nest', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'nest', 'sub', 'B.md'), '# 册\n\n## 甲节\nx\n');
    chk('子目录里的册子也要查（旧 books() 整个扫不到）', run(path.join(root, 'nest'), false) === 1);

    // 1103：现行口径卡门禁——超过 30 KB 的册子必须在第一个实体节前给出“现行怎么做”的卡。
    const pad = '\n' + 'x'.repeat(31000);
    fs.mkdirSync(path.join(root, 'nocard'), { recursive: true });
    fs.writeFileSync(path.join(root, 'nocard', 'A.md'),
      '# 册\n\n**本册目录**：甲节\n\n> 普通说明\n\n## 甲节\nx\n' + pad);
    chk('超过 30 KB 的册子缺现行口径卡必须判负', run(path.join(root, 'nocard'), false) === 1);

    fs.mkdirSync(path.join(root, 'card'), { recursive: true });
    fs.writeFileSync(path.join(root, 'card', 'A.md'),
      '# 册\n\n**本册目录**：甲节\n\n> **现行口径卡（999）**：现在怎么做／去哪节／跑什么命令。\n\n## 甲节\nx\n' + pad);
    chk('超过 30 KB 且册首有现行口径卡必须报绿', run(path.join(root, 'card'), false) === 0);

    fs.mkdirSync(path.join(root, 'retired'), { recursive: true });
    fs.writeFileSync(path.join(root, 'retired', 'A.md'),
      '# 册\n\n**本册目录**：甲节\n\n> **现行口径卡（999）**：客户机通道照旧。\n\n## 甲节\nx\n' + pad);
    chk('现行口径卡用旧术语且无历史/兼容标记必须判负', run(path.join(root, 'retired'), false) === 1);

    fs.mkdirSync(path.join(root, 'retiredok'), { recursive: true });
    fs.writeFileSync(path.join(root, 'retiredok', 'A.md'),
      '# 册\n\n**本册目录**：甲节\n\n> **现行口径卡（999）**：历史旧称（客户机/内部机）按外部机口径理解。\n\n## 甲节\nx\n' + pad);
    chk('现行口径卡旧术语带历史旧称标记必须报绿', run(path.join(root, 'retiredok'), false) === 0);

    fs.mkdirSync(path.join(root, 'badcmd'), { recursive: true });
    fs.writeFileSync(path.join(root, 'badcmd', 'A.md'),
      '# 册\n\n**本册目录**：甲节\n\n> **现行口径卡（999）**：跑 `no_such_tool_zz.py` 校验。\n\n## 甲节\nx\n' + pad);
    chk('现行口径卡引用不存在的脚本必须判负', run(path.join(root, 'badcmd'), false) === 1);

    fs.mkdirSync(path.join(root, 'goodcmd', 'publish-pipeline', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'goodcmd', 'publish-pipeline', 'scripts', 'real_tool.py'), '# real\\n');
    fs.writeFileSync(path.join(root, 'goodcmd', 'A.md'),
      '# 册\n\n**本册目录**：甲节\n\n> **现行口径卡（999）**：先 `runtime\\python\\python.exe publish-pipeline\\scripts\\real_tool.py --check <YYYYMMDD>` 再干别的。\n\n## 甲节\nx\n' + pad);
    chk('现行口径卡引用真实脚本（带占位符 flags）必须报绿', run(path.join(root, 'goodcmd'), false) === 0);

    chk('扫描面不存在要退 2（不许静默当通过）', run(path.join(root, 'nope'), false) === 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(bad ? '自测 ' + bad + ' 例不符预期' : '自测全通过（判据能红也能绿）');
  return bad ? 1 : 0;
}

const dirArgIdx = process.argv.indexOf('--dir');
const DIR = dirArgIdx >= 0 ? path.resolve(process.argv[dirArgIdx + 1]) : path.join(ROOT, '规范');
if (process.argv.includes('--selftest')) process.exit(selfTest());
process.exit(run(DIR, process.argv.includes('--fix')));
