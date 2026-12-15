// check_memory_index.js —— 记忆索引体检（0915 用户要求「索引瘦身 + 校验脚本」）
//
// 为什么要有：`MEMORY.md` 是**每次会话都全量加载**的索引，太长会把会话预算吃掉、也让条目互相挤。
//   ⚠ 1014 改线：原上限 24.4 KB 是 0915 取证到的 **ZCode 客户端自动加载上限**（超出部分静默截断，
//   症状＝「明明写过却想不起来」）。ZCode 已于 0924 卸载，实测 Qoder 不按字节截 ⇒ 那个截断机制
//   已不存在，上限只剩「本方自定预算」这一条性质；而预算贴死在 24,985 B（实测余量 2.6 字节）
//   等于给每次新增记忆都埋一次硬失败，所以抬到 32 KB（提醒线 28 KB），并改为**报字节余量**、
//   不再用两个都四舍五入到 KB 的数字糊弄人。改线记录＝规范/记忆与规则维护.md「1014 记忆索引改线」。
// 表现就是「明明写了这条记忆，会话里却想不起来」。而条目本身又会随会话越写越长
// （0915 实测：62 条 / 47.2 KB / 平均 428 字符 / 最长 2837），没人管就会退化成把正文抄进索引。
// 所以把「索引只放短指针」这条硬规则机器化：细节留在主题文件里，索引只管指路。
//
// 体检项（**Agent 记忆库**，硬性）：正本＝工作空间 `产物库/文档/Agent记忆库/`（0924 迁入，入 git、随整体包）。
//   ⚠ 0924 前这里查的是 ZCode 的 `~/.zcode/cli/memories/projects/*/memory`——ZCode 已卸载，那条路已不存在。
//   Qoder 项目记忆位 `~/.qoder*/projects/<项目键>/memory` 应是指向正本的**整目录联接**（0924 便携机实测：
//   目录名按机器不同——公司机 `.qoder`、本机 `.qoder-cn`，所以脚本扫 `~/.qoder*` 而不是写死一个名字）。
//   断了不判负只提示（正本还在，但新会话读不到记忆＝等于失忆）。
//   ① 索引总量 ≤ 32 KB（1014 改线；≤28 KB 之外报提醒）
//   ② 单条 ≤200 字符（>150 提示收敛；这是硬指标，别把正文抄进索引）
//   ③ 每个 `](x.md)` 链接都能落到真实文件（悬空链接 = 死指针）
//   ④ 磁盘上每个主题 .md 都被索引（漏索引 = 这条记忆等于不存在）
//   ⑤ 无重复链接
//   ⑥ 主题文件 frontmatter 齐备：name 与文件名一致 / description / metadata.type ∈ 四类
//   ①b 索引行尾必须是 LF（1017 立）：① 按**真字节**量，CRLF 每行多占 1 B——python `Path.write_text()`
//     （newline=None＝Windows 写 CRLF）改一遍 188 行的索引就白吃 188 B，体检余量从 230 B 掉到 42 B，
//     看着像「内容超标」其实全是行尾。本仓正本一律 LF（git 里存的也是 LF），所以判负、不静默吃预算。
// 体检项（应用侧 .workbuddy\memory\MEMORY.md，只提示不判负）：体积、是否声明 AGENTS.md 为权威
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\check_memory_index.js [--dir <记忆库目录>] [--report <日志路径>]
//   全绿退出码 0；有硬性失败退出码 1。控制台中文在 cmd 里会乱码，建议带 --report 看日志文件。

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..', '..');
// 索引体积硬线＝**客户端实测截断值**留余量，不是自定预算：1015 实证 Qoder 在 **25 000 字节**处截断项目记忆索引
//（现象＝会话里收到「WARNING: MEMORY.md is 25049 bytes (limit: 25000) … Only part of it was loaded」——**后面的条目直接没加载**，
// 不是报错、是静默少读）。1014 那次把它放到 32 KB 的依据「实测 Qoder 不按字节截」只对 **AGENTS.md** 成立，对记忆索引不成立 ⇒ 回线。
const LIMIT_KB = 24;          // 24 KB＝25 000 B 硬顶留约 1 KB 余量（新增一条记忆约 150–200 B）
const SOFT_LIMIT_KB = 22;     // 提醒线：过线不判负，但要在输出里说一声（与 AGENTS.md 的 30/28 同族做法）
const LINE_FAIL = 200;        // 单条硬上限
// 1123 用户定：索引余量 < 200 B 时**新增记忆必须先归档**。判据不做成常态红项（resting 状态会自己红），
//   做成 `--will-add "<整行>"` 预占闸——它判的是「加完之后还剩多少」，所以只在有人真要加条目时才挡。
const WILL_ADD_MIN_B = 200;
const LINE_WARN = 150;        // 单条建议上限
const TYPES = ['user', 'feedback', 'project', 'reference'];

const argv = process.argv.slice(2);
const argOf = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };

const out = [];
const say = (s) => { out.push(s); console.log(s); };

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  say(`${ok ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? '  —— ' + detail : ''}`);
}
function note(s) { say(`   · ${s}`); }

// ---------- 定位记忆库 ----------
function findIndexDirs() {
  const explicit = argOf('--dir');
  if (explicit) return [path.resolve(explicit)];
  const dirs = [];
  // ① 正本＝工作空间内的 Agent 记忆库（入 git、随整体包，换机不丢）
  const canon = path.join(ROOT, '产物库', '文档', 'Agent记忆库');
  if (fs.existsSync(path.join(canon, 'MEMORY.md'))) dirs.push(canon);
  // ② Qoder 项目记忆位应是通向正本的整目录联接；判据＝realpath 指向正本，不判负只提示（正本还在，但新会话读不到记忆＝等于失忆）
  //   ⚠ 目录名与项目键都按机器不同：公司机 `~\.qoder`、便携机 `~\.qoder-cn` ⇒ 扫 `~/.qoder*/projects/*/memory`，别写死名字
  const home = process.env.USERPROFILE || process.env.HOME;
  const derivedKey = ROOT.replace(/:/g, '-').replace(/[\\/]/g, '-');
  const key = (p) => fs.realpathSync(p).toLowerCase().replace(/\\/g, '/');
  try {
    const canonKey = key(canon);
    const found = [];
    const projectsOf = (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []);
    for (const dot of projectsOf(home)) {
      if (!/^\.qoder/.test(dot)) continue;
      const projRoot = path.join(home, dot, 'projects');
      for (const k of projectsOf(projRoot)) {
        const m = path.join(projRoot, k, 'memory');
        if (fs.existsSync(m)) found.push({ key: k, path: m });
      }
    }
    // 1110 起公司机同时有 .qoder（国际版残留）与 .qoder-cn（Qoder CN）两个记忆位：
    //   旧写法 find 到"任意一个通向正本"就打 ✓——CN 那个断了门禁照样绿（一份绿罩着两份位）。
    //   现改成：本项目键的每一个记忆位都要各自通向正本，断一个报一个 ⚠。
    const mine = found.filter((f) => f.key === derivedKey);
    if (!dirs.length) { /* 正本都不在，镜像无从谈 */ }
    else if (!mine.length) say(`ℹ 未找到本项目（键 ${derivedKey}）的 Qoder 记忆位 ~/.qoder*/projects/*/memory ⇒ 新会话读不到这套记忆`);
    else {
      for (const f of mine) {
        let okLink = false;
        try { okLink = key(f.path) === canonKey; } catch (e) { okLink = false; }
        if (okLink) say(`✓ 镜像位（Qoder 项目记忆）= 整目录联接，指向正本：${f.path}`);
        else say('⚠ Qoder 项目记忆位存在但不是通向正本的联接（会出现两份各自漂的正本）：' + f.path);
      }
    }
  } catch (e) { say('ℹ 镜像位探测异常：' + e.message); }
  return dirs;
}

const ENTRY_RE = /^\s*-\s*\[([^\]]*)\]\(([^)]+)\)\s*(?:—\s*(.*))?$/;

function checkIndexDir(dir) {
  say(`\n===== 索引体检：${dir} =====`);
  const indexPath = path.join(dir, 'MEMORY.md');
  const text = fs.readFileSync(indexPath, 'utf8');
  const lines = text.split(/\r?\n/);

  // ① 体积
  const bytes = Buffer.byteLength(text, 'utf8');
  // 输出**字节与余量**：以前两个数都四舍五入成 KB（「24.4 KB / 24.4 KB」），把「只剩 2 字节」
  //   这种悬崖显示成正常态。KB 只当人话，字节才是判据。
  const _limB = Math.round(LIMIT_KB * 1024), _softB = Math.round(SOFT_LIMIT_KB * 1024);
  // 真正要盯的分母是**客户端截断位**（25 000 B），不是我们的自定预算：超出自定预算只是判负，
  // 超出 25 000 B 是**后面的条目静默不加载**。所以两个余量都报出来。
  const _capB = 25000;
  check('① 索引体积 ≤ ' + LIMIT_KB + ' KB', bytes <= _limB,
    bytes + ' B / 上限 ' + _limB + ' B（余 ' + (_limB - bytes) + ' B）｜Qoder 实测截断位 ' + _capB + ' B｜距截断还剩 '
    + (_capB - bytes) + ' B ≈ ' + Math.max(0, Math.floor((_capB - bytes) / 190)) + ' 条记忆' + (bytes > _softB ? ' ⚠ 已过提醒线 ' + SOFT_LIMIT_KB + ' KB' : ''));

  // ①c 新增预占（1123 用户定）：带 --will-add 才判，报「加完之后」的余量
  const willAdd = argOf('--will-add');
  if (willAdd !== null) {
    const addB = Buffer.byteLength(willAdd, 'utf8') + 1;
    const after = _limB - (bytes + addB);
    check('①c 新增后余量 ≥ ' + WILL_ADD_MIN_B + ' B', after >= WILL_ADD_MIN_B,
      '现 ' + bytes + ' B ＋新行 ' + addB + ' B ⇒ 加完余 ' + after + ' B'
      + (after < WILL_ADD_MIN_B
        ? ' ⇒ **先归档一轮再加条目**（筛法与本轮清单＝reference-memory-archive-20261123.md；瘦身只能改钩子＝0922 纪律）'
        : '（余量够，可直接写）'));
  }

  // ①b 行尾（1017 立，见文件头①b 条）：CR 不改变内容却虚增体积，把 ① 的预算悄悄吃掉
  const crs = (text.match(/\r/g) || []).length;
  check('①b 索引行尾＝LF（不得含 CR）', crs === 0,
    crs + ' 个 CR ⇒ ① 的字节数虚高 ' + crs + ' B；复原＝read_bytes().replace(b"\\r\\n", b"\\n") 后 write_bytes');

  // 解析条目
  const entries = [];
  lines.forEach((l, i) => {
    const m = l.match(ENTRY_RE);
    if (m) entries.push({ line: i + 1, title: m[1], target: m[2].trim(), hook: (m[3] || '').trim(), raw: l });
  });
  say(`   条目数：${entries.length}`);

  // ② 行长
  const overFail = entries.filter((e) => [...e.raw].length > LINE_FAIL);
  const overWarn = entries.filter((e) => [...e.raw].length > LINE_WARN && [...e.raw].length <= LINE_FAIL);
  check(`② 单条 ≤${LINE_FAIL} 字符`, overFail.length === 0,
    overFail.length ? `${overFail.length} 条超限，最长 ${Math.max(...entries.map((e) => [...e.raw].length))}` : `最长 ${Math.max(...entries.map((e) => [...e.raw].length))}`);
  if (overWarn.length) note(`提示：${overWarn.length} 条 >${LINE_WARN} 字符，建议再收敛（行长=${[...overWarn[0].raw].length} 起，如「${overWarn[0].title}」）`);

  // 无钩子（只有标题，没有一句话说明）
  const noHook = entries.filter((e) => !e.hook);
  if (noHook.length) note(`提示：${noHook.length} 条没有一句话说明（只有标题+链接），将来会想不起它是什么`);

  // ③ 链接可落盘
  const dangling = entries.filter((e) => !fs.existsSync(path.join(dir, e.target)));
  check('③ 链接无悬空', dangling.length === 0,
    dangling.length ? dangling.map((e) => `${e.target}（第 ${e.line} 行）`).join(', ') : `${entries.length} 个链接全部命中`);

  // ④ 全覆盖
  const onDisk = fs.readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'MEMORY.md');
  const indexed = new Set(entries.map((e) => e.target));
  const unindexed = onDisk.filter((f) => !indexed.has(f));
  check('④ 主题文件全部被索引', unindexed.length === 0,
    unindexed.length ? `未索引：${unindexed.join(', ')}` : `${onDisk.length} 个主题文件全部在索引里`);

  // ⑤ 无重复
  const dup = entries.map((e) => e.target).filter((t, i, a) => a.indexOf(t) !== i);
  check('⑤ 无重复条目', dup.length === 0, dup.length ? [...new Set(dup)].join(', ') : '无重复');

  // ⑥ frontmatter
  const badFm = [];
  for (const f of onDisk) {
    const t = fs.readFileSync(path.join(dir, f), 'utf8');
    const fm = (t.match(/^---\r?\n([\s\S]*?)\r?\n---/) || [])[1];
    if (!fm) { badFm.push(`${f}(无 frontmatter)`); continue; }
    const name = (fm.match(/^name:\s*(.+)$/m) || [])[1];
    const desc = (fm.match(/^description:\s*(.+)$/m) || [])[1];
    const type = (fm.match(/^\s*type:\s*(\S+)/m) || [])[1];
    const problems = [];
    if (!name) problems.push('缺 name');
    else if (name.trim() !== f.replace(/\.md$/, '')) problems.push(`name(${name.trim()})≠文件名`);
    if (!desc) problems.push('缺 description');
    if (!type) problems.push('缺 metadata.type');
    else if (!TYPES.includes(type)) problems.push(`type=${type} 不在 ${TYPES.join('/')}`);
    if (problems.length) badFm.push(`${f} → ${problems.join('、')}`);
  }
  check('⑥ 主题文件 frontmatter 齐备', badFm.length === 0,
    badFm.length ? `${badFm.length} 个有问题` : `${onDisk.length} 个文件格式正确`);
  badFm.forEach((s) => note(s));
}

// ---------- 应用侧（另一套格式：分节正文，不是链接索引）----------
function checkAppSide() {
  const p = path.join(ROOT, '.workbuddy', 'memory', 'MEMORY.md');
  say(`\n===== 应用侧记忆（只提示、不判负）：${p} =====`);
  if (!fs.existsSync(p)) { note('不存在，跳过'); return; }
  const t = fs.readFileSync(p, 'utf8');
  const kb = Buffer.byteLength(t, 'utf8') / 1024;
  note(`体积 ${kb.toFixed(1)} KB / ${t.split(/\r?\n/).length} 行`);
  if (kb > 24.4) note('⚠ 已超过记忆索引同款体积预算；应用侧是整套加载，越长越贵，建议把细节推给主题文件与 AGENTS.md');
  // 权威声明：冲突时以 AGENTS.md 为准（这条是跨会话一致性的根，不能被删）
  const head = t.split(/\r?\n/).slice(0, 10).join('\n');
  note(head.includes('AGENTS.md') ? '✓ 开头仍声明 AGENTS.md 为权威' : '⚠ 开头没有「AGENTS.md 为权威」的声明，冲突仲裁会失去依据');
  // 日期日志体量
  const logs = fs.readdirSync(path.dirname(p)).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f));
  const total = logs.reduce((s, f) => s + fs.statSync(path.join(path.dirname(p), f)).size, 0);
  note(`每日日志 ${logs.length} 篇 / ${(total / 1024).toFixed(0)} KB（不占索引，按需查）`);
}

// ---------- 主流程 ----------
const dirs = findIndexDirs();
if (!dirs.length) {
  say('❌ 没找到 Agent 记忆库正本：' + path.join(ROOT, '产物库', '文档', 'Agent记忆库', 'MEMORY.md') + '（0924 迁移未落地或被误删 ⇒ 从 git 历史/整体包恢复该目录）');
  process.exit(1);
}
dirs.forEach(checkIndexDir);
checkAppSide();

const failed = results.filter((r) => !r.ok);
say(`\n结果：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) say('失败项：\n' + failed.map((f) => '  ✗ ' + f.name).join('\n'));

const report = argOf('--report');
if (report) {
  fs.mkdirSync(path.dirname(path.resolve(report)), { recursive: true });
  fs.writeFileSync(path.resolve(report), out.join('\n') + '\n', 'utf8');
  console.log(`（报告已写入 ${path.resolve(report)}）`);
}
process.exit(failed.length ? 1 : 0);
