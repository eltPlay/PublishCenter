// check_instruction_load.js —— 指令文件**体积预算**体检 + 搬册规划（0915 立，0924 改线）
//
// 为什么要有：AGENTS.md 是「所有会话必读的权威记忆」，它每一段都是**所有会话一起付的位置成本**。
// 0915 那次实测量的其实是**已卸载的 ZCode 客户端**的硬顶（`D:\ZCode\resources\glm\zcode.cjs` 的
// `X3n = 100*1024`，超出部分整段丢弃、上下文里只留一句 `[File truncated: AGENTS.md]`）；
// 0922 的受控实测另证明 **Qoder 不按固定字节截**（一份 259.1 KB 的 AGENTS.md 被整份装进上下文）。
// ⇒ 现在的 30 KB **不是哪个客户端的天花板，而是 0924 用户定的预算**：
//   过线就得主动把整节搬进 `规范/` 参考册、原地留一行指针——本脚本负责把「该搬哪几节」量出来。
// 项目级指令文件名：ZCode 侧取过证＝只认 AGENTS.md（`Q3n = ["AGENTS.md"]`）；
// 本会话（Qoder）实测装载的也是工作空间的 AGENTS.md。别的名字（CLAUDE.md 等）在本工作空间没有使用。
//
// 体检输出：总量对预算、若按预算线切会切在第几行第几字节、被切掉的章节清单、可搬章节（按体积降序）。
// 用法：runtime\node\node.exe publish-pipeline\scripts\check_instruction_load.js [--report <日志>] [--sections] [--root <目录>]
//   全在预算内退出码 0；超预算退出码 1（该瘦身了）。
//   控制台中文在 cmd 里会乱码，建议带 --report 看日志文件。

const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const argOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
// 1102 F2：--root 让夹具能在临时树上跑（证明「缺 AGENTS.md 会红」），默认仍是本工作空间。
const ROOT = argOf('--root') ? path.resolve(argOf('--root')) : path.join(__dirname, '..', '..');
// 阈值与「可搬章节」判定与钩子（rule_guard.js）、selfcheck 共用同一份实现（rule-checks.js），
// 免得三处各写一遍必然漂移
const checks = require(path.join(__dirname, 'rule-checks.js'));

const out = [];
const say = (s) => { out.push(s); console.log(s); };

// ---------- ① 预算上限（唯一实现见 rule-checks.instructionLimit / HARD_BYTES） ----------
function budgetLimit() {
  const { limit, source } = checks.instructionLimit();
  return { limit, source };
}

// ---------- ② 逐文件量「按预算线会切在哪」 ----------
function measure(file) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const total = Buffer.byteLength(text, 'utf8');
  let off = 0, cutLine = 0, cutAt = 0;
  for (let i = 0; i < lines.length; i++) {
    const b = Buffer.byteLength(lines[i], 'utf8') + (i < lines.length - 1 ? 1 : 0);
    if (off < limit && off + b > limit) { cutLine = i + 1; cutAt = limit - off; }
    off += b;
  }
  const cut = total > limit;
  return { file, total, lines: lines.length, cut, cutLine, cutAt, arr: lines };
}

// --sections：不管有没有过线都列出「可搬章节」（整理归纳时用，也是它的机器入口）
const forceSections = argv.includes('--sections');

const { limit, source } = budgetLimit();
say(`AGENTS.md 体积预算：${limit} 字节（${(limit / 1024).toFixed(0)} KB）  —— ${source}`);
say(`说明：这是**人为预算**、不是某个客户端的截断行为（ZCode 的 100 KB 硬顶随 0924 卸载一起作废；Qoder 0922 实测不按固定字节截）。过线就该主动搬册。`);

const targets = [
  { name: '工作空间 AGENTS.md', file: path.join(ROOT, 'AGENTS.md'), must: true },
  // 用户级那份是 ZCode 的独立额度通道（<home>\.zcode\AGENTS.md），随 0924 卸载消失；
  // Qoder 侧 0924 实测**没有**用户级 AGENTS.md 通道（`~\.qoder\AGENTS.md` 不存在），故不再列入。
];

let over = 0;
for (const t of targets) {
  say(`\n===== ${t.name}：${t.file} =====`);
  if (!fs.existsSync(t.file)) {
    // 1102 F2：must:true 的条目缺失＝「本次什么都没验」，不能当「不存在，跳过」。
    // 旧实现正是这样：临时树没有 AGENTS.md 也打「超预算 0 个」+ exit 0，门禁全绿而判据根本没跑。
    if (t.must) { over++; say('  ❌ 必须存在的指令文件不在（must:true）——本次什么都没验，按失败处理'); }
    else say('  （不存在，跳过）');
    continue;
  }
  const m = measure(t.file);
  say(`  总量 ${(m.total / 1024).toFixed(1)} KB / ${m.lines} 行`);
  if (!m.cut) {
    say(`  ✅ 在预算内（${(m.total / 1024).toFixed(1)} KB ≤ ${(limit / 1024).toFixed(0)} KB）`);
    if (m.total > checks.SOFT_BYTES || forceSections) {
      if (!(m.total > checks.SOFT_BYTES)) say(`  （已按 --sections 强制列出可搬章节；当前未过 ${(checks.SOFT_BYTES / 1024).toFixed(0)} KB 提醒线）`);
      else say(`  ⚠ 但已过 ${(checks.SOFT_BYTES / 1024).toFixed(0)} KB 提醒线（余量 ${((limit - m.total) / 1024).toFixed(1)} KB）——**接着再加长段落就会顶到上限**，下面给出可搬走的章节`);
      printMovable(m);
    }
    continue;
  }
  over++;
  say(`  ❌ 超出预算：${(m.total / 1024).toFixed(1)} KB > ${(limit / 1024).toFixed(0)} KB（超出 ${((m.total - limit) / 1024).toFixed(1)} KB）`);
  say(`     按预算线切的话，切点在第 ${m.cutLine} 行第 ${m.cutAt} 字节处，即 ${(limit / m.total * 100).toFixed(0)}% 之后不再进上下文`);
  say(`     该搬的章节（切点之后的整节）：`);
  let chars = 0;
  m.arr.slice(m.cutLine - 1).forEach((l) => {
    chars += Buffer.byteLength(l, 'utf8') + 1;
    if (/^#{2,3}\s/.test(l)) say(`       +${(chars / 1024).toFixed(0)} KB  ${l.slice(0, 60)}`);
  });
  say(`     → 瘦身方向：要「每次会话都生效」的规则留在 ${limit / 1024} KB 预算内，长细则外链到 规范\\ 参考册 / skill 的 references\\ / 产物库\\文档\\，此处只留一行指针。`);
  printMovable(m);
}

// 列出「整节搬走」的候选（两种「不能搬」分开标：①含必备规则标记——搬走完整性检查会红；
// ②含 skill 现役名单那一行——搬走名册那道会静默失效，而第五步③根本不会跑到它。1021 补的第二种）
function printMovable(m) {
  if (!m.arr) return;
  const secs = checks.movableSections(m.arr.join('\n'), 6);
  say('  ── 可搬章节（按体积降序；「搬」= 整节原样移进 规范/<册>.md 或 skill references/，原地只留一行指针）──');
  for (const s of secs) {
    const label = s.movable ? '✅ 可搬'
      : (s.roster ? '⛔ 含 skill 现役名单登记正本·不可搬（R2/C3 只读 AGENTS.md，判据自测＝rule-checks.js --selftest）'
        : '⛔ 含必备规则标记·不可搬');
    say(`     ${label}  ${(s.bytes / 1024).toFixed(1)} KB  ${s.title}  （第 ${s.lines} 行）`);
  }
  const savable = secs.filter((s) => s.movable).reduce((n, s) => n + s.bytes, 0);
  say(`     可搬合计约 ${(savable / 1024).toFixed(1)} KB（本次只列前 6 大节）`);
}

const present = targets.filter((t) => fs.existsSync(t.file)).length;
say(`\n结果：${present}/${targets.length} 个指令文件在位，超预算/缺件 ${over} 个`);

// ---------- ③ 别名表体检：`publish-pipeline/rules/section-aliases.json` 里指的文件必须真的在 ----------
// 0915 拆册后，历史文档/定时任务/代码注释仍按旧节名引用 AGENTS.md；1103 起别名表正本外置为
// JSON（AGENTS 只留指针），这张 JSON 就是那些旧引用的解析依据；指向空气 = 引用再次失联。
const ALIAS_JSON = path.join(ROOT, 'publish-pipeline', 'rules', 'section-aliases.json');
if (!fs.existsSync(ALIAS_JSON)) {
  say('\n⚠ 没找到别名表正本 publish-pipeline/rules/section-aliases.json：历史旧节名引用将无法解析');
  over++;
} else {
  let aliasRows = [];
  try { aliasRows = JSON.parse(fs.readFileSync(ALIAS_JSON, 'utf8')).rows || []; }
  catch (e) { say(`\n❌ 别名表正本不是合法 JSON：${e.message}`); over++; }
  if (!over) {
    if (!aliasRows.length) {
      say('\n⚠ 别名表 JSON 解析出 0 行：历史引用将无法解析');
      over++;
    } else {
      const bad = [];
      for (const r of aliasRows) {
        const targetsInRow = [...(r.right || '').matchAll(/`([^`]+\.md)`/g)].map((m) => m[1]).filter((x) => x !== 'AGENTS.md');
        for (const t of targetsInRow) {
          if (!fs.existsSync(path.join(ROOT, t))) bad.push(`${t}（表里指向它，文件不存在）`);
        }
      }
      const stillHere = aliasRows.some((r) => r.selfOnly === true);
      if (bad.length) { say(`\n❌ 别名表指向的文件缺失：\n   ` + bad.join('\n   ')); over++; }
      else say(`\n✅ 别名表体检：${aliasRows.length} 行，指向的文件全部存在${stillHere ? '（含 selfOnly 行）' : ''}`);
    }
  }
}
const report = argOf('--report');
if (report) {
  fs.mkdirSync(path.dirname(path.resolve(report)), { recursive: true });
  fs.writeFileSync(path.resolve(report), out.join('\n') + '\n', 'utf8');
  console.log(`（报告已写入 ${path.resolve(report)}）`);
}
process.exit(over ? 1 : 0);
