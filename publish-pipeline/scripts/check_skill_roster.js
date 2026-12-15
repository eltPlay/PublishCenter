#!/usr/bin/env node
/**
 * scripts/check_skill_roster.js —— skill「登记名册 ↔ 本机实装」对账门禁（0925 立）
 *
 * 为什么有这个脚本：AGENTS.md「skill 归档约定」自己承认了一个盲区——`check_doc_refs.js` 只扫
 * 仓内 `.workbuddy/skills`，**用户级那份失踪/多出来它都看不见**，对账一直靠手工 `ls` + `Glob`。
 * 0925 一天之内这个盲区咬了两次：① 三条 skill 在仓内与 `~/.qoder-cn/skills` 各存一份，其中
 * `windows-gitbash-scripting-traps` 两份内容已经漂（差 2 行）；② 另有 4 条只躺在用户级目录，
 * 不进 git、不进整体包，换机/重装即丢，且没有任何一处文档登记过它们。
 * 按 0908 元规则「纯文本规则在批量作业里默认会被漏掉，脚本校验才算生效」，把它做成门禁。
 *
 * 两层正本口径（本脚本是这条口径唯一的机器判据）：
 *   · **工作空间级 skill** ⇒ 正本必须在仓内 `.workbuddy/skills/<名>/`（进 git、随整体包分发），
 *     并登记在 AGENTS.md「skill 归档约定」那一行。
 *   · **机器级 / 跨项目 skill**（讲的是本机工具链，换到别的工作空间照样成立）⇒ 允许正本躺在
 *     用户级目录，但**必须**登记在 `规范/记忆与规则维护.md`「机器级 skill 登记处」表里，写清位点。
 *     没登记＝没人知道有它＝换机即静默失忆。
 *
 * 用法：
 *   node publish-pipeline/scripts/check_skill_roster.js
 *   node publish-pipeline/scripts/check_skill_roster.js --selftest   # 假 root + 假 HOME 逐例证明能红
 *
 * 检查面（R = roster）：
 *   R1 同名跨层并存（仓内 + 用户级各一份）——两份必然各自漂，一律判负，并打出漂没漂
 *   R2 仓内 skill 未登记 AGENTS.md 现役清单
 *   R3 用户级 skill 未登记「机器级 skill 登记处」（含该节整节缺失）
 *   R4 登记处列了「该本机实装」但本机该位点根本没有（名册过期 / 换机后未重建）
 *      —— 0927 起按登记处「哪台机实装」一列分机器：只有该行声明包含本机（或写「两台」、或整列缺失、
 *      或本机认不出别名）时才断言；声明是别台机的只打 ℹ 跳过，否则公司机永远红在便携机那三条上。
 *   R5 skill 目录名 ≠ frontmatter `name:`，或缺 `name:`（挪目录就会造出这种坏 skill）
 *   R6 备份形态混进扫描面：① 目录名含 backup/bak/copy/副本（带 SKILL.md 会被当正经 skill 触发）；
 *      ② 1008 扩＝skill 目录树内**任意层级**的文件名呈备份形态也判负。加这条的原因＝0925 只查目录名，
 *      结果 references/、scripts/ 里躺着 4 份 *.bak-<日期> 留底件无人管，其中 example_b.md 的那份与正本已漂 17 行
 *      （副本还写着「UC头条类池 1 家」「沪上热线网在池」，现行口径是池归零＋该家 0928 停用）。
 *      留底位＝仓内 .workbuddy/zcode-backup/skill-retained/<日期>/、用户级 home 下 skills-dedup-backup-<日期>/。
 *   R9 旧术语裸用（1103 加）：「客户机／内部机／WorkBuddy-／WorkbuddyWorkSpace」只能以历史/兼容身份
 *      （同行带标记）或反引号字面量（文件名／现行计划任务名）出现；裸用＝把 1103 前的旧称当现行词，
 *      下一个读 skill 的会话会拿旧口径干活。反引号剔除口径与 R8b 同源（引用不算正文）。
 *   ℹ 用户级位点整体不存在 ⇒ 只提示（公司机/新装机的正常态，不判负）
 *
 * ⚠ 用户级位点是**枚举** `~/.qoder*`、`~/.agents*` 下真实存在的 skills 目录，加上 `~/.config/opencode/skills/`
 *   （1019 加：OpenCode/OpenChamber 的部署点，opencode-client-config 的部署目标），不拼死单一名字：
 *   便携机点目录是 `.qoder-cn`、公司机是 `.qoder`，拼死名字会让 R3/R4 在其中一台机上恒假＝死代码。
 */

const fs = require('fs');
const path = require('path');
const { WS_ROOT } = require('../lib/wsroot');
// 现役清单段的判据＝唯一实现 lib/skill-roster.js（与 check_doc_refs.js 的 C3 同源，抄两份必漂）
const { agentsRosterSegment } = require('../lib/skill-roster');

const argv = process.argv.slice(2);
const SELFTEST = argv.includes('--selftest');

const BOOK_SECTION = '机器级 skill 登记处';
// 备份形态目录名指纹：混进扫描面就等于"同名两份"，而遍历器不会区分它们
const BACKUP_RE = /(backup|-bak\b|\.bak|copy|副本|_old|~$)/i;

// 登记表「哪台机实装」一列允许的标签 → 该标签对应用户目录名（大小写不敏感）。
// 为什么按「用户目录名」而不是机器名/盘符：机器级 skill 的位点本来就是 ~/.qoder*/，跟着用户走。
// ⚠ 认不出本机时**不跳过任何行**（全查）——宁可多报一条红，也不能让跨机条目静默无人验（0927 定）。
const MACHINE_USERS = { '公司机': ['administrator'], '便携机': ['eltplay'] };
const MACHINE_ALL = ['两台', '两台机', '全部', 'all'];

function machineLabel(home) {
  const u = String(home || '').split(/[\\/]/).filter(Boolean).pop() || '';
  for (const label of Object.keys(MACHINE_USERS)) {
    if (MACHINE_USERS[label].includes(u.toLowerCase())) return label;
  }
  return null;
}

/** 解析「哪台机实装」单元格 → {all:bool, labels:string[]}；空/未知标签一律按「全查」处理 */
function parseMachines(cell) {
  const t = (cell || '').replace(/[`*]/g, '').trim();
  if (!t) return { all: true, labels: [] };
  if (MACHINE_ALL.some((k) => t.includes(k))) return { all: true, labels: [t] };
  const labels = Object.keys(MACHINE_USERS).filter((k) => t.includes(k));
  return labels.length ? { all: false, labels } : { all: true, labels: [t] };
}

/** 在规则文件里找「第二份现役清单」：某一行既带「现役/清单」字样、又用反引号枚举了 >=3 个已知 skill 名。
 *  扫描面＝规范/*.md（AGENTS.md 那一行是正本，跳过）。不扫 skill 正文——skill 之间互相点名是正常引用。 */
function findDuplicateRosters(root, skillNames) {
  const out = [];
  const bookDir = path.join(root, '规范');
  if (!fs.existsSync(bookDir)) return out;
  const files = fs.readdirSync(bookDir).filter((n) => n.endsWith('.md')).map((n) => ({ rel: '规范/' + n, p: path.join(bookDir, n) }));
  for (const f of files) {
    const txt = fs.readFileSync(f.p, 'utf8');
    txt.split(/\r?\n/).forEach((l, k) => {
      if (!/现役|清单/.test(l)) return;   // 正文里互相点名是正常引用，只有"像是在列清单"的行才算
      const names = skillNames.filter((n) => l.includes('`' + n + '`'));   // 必须反引号包裹
      if (names.length >= 3) out.push({ rel: f.rel, line: k + 1, names });
    });
  }
  return out;
}

// ---------------------------------------------------------------- R8 用：正文行抽取
// 判据：只比"逐字相同的整行"。0925 实测这个口径在 12 条 skill × 9 本规则册上零误报
// （唯一命中的是搬册溯源标记行，见 DUP_EXEMPT），所以可以定成"命中即判负"。
// ⚠ 改写式重复（换个说法重述同一事实）R8a 看不见——1008 起由 R8b（跨行中文窗口、>=2 行对判负）接手；
//   两层加起来才可称"重复都已拦下"，指针行与代码块仍在豁免面内。
const DUP_EXEMPT = /自 AGENTS\.md 搬入|正文一字未改|整节原样/;
const DUP_MIN_LEN = 30;

function normLine(s) {
  return s.replace(/^[\s>*\-+\d.、）)]+/, '').replace(/\s+/g, ' ').trim();
}

/** 一个 md 文件的"正文行"（去 frontmatter、去 fenced code block、归一化、>=30 字符） */
function proseLines(file) {
  const lines = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  if (lines[0] && lines[0].trim() === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0) start = end + 1;
  }
  const out = [];
  let inFence = false;
  for (let i = start; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\s*```/.test(raw)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const t = normLine(raw);
    if (t.length >= DUP_MIN_LEN && !DUP_EXEMPT.test(t)) out.push({ text: t, line: i + 1 });
  }
  return out;
}

function walkMd(dir) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    let st;
    try { st = fs.lstatSync(p); } catch (e) { continue; }
    if (st.isDirectory()) out.push(...walkMd(p));
    else if (n.endsWith('.md')) out.push(p);
  }
  return out;
}

/** skill 目录树内的正文文件（.md + .json——references/media-plan.json 的注解串也是给会话读的口径面） */
function walkSkillFiles(dir) {
  const out = [];
  const walk = (d) => {
    let st;
    try { st = fs.statSync(d); } catch (e) { return; }
    if (!st.isDirectory()) return;
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      let s2;
      try { s2 = fs.lstatSync(p); } catch (e) { continue; }
      if (s2.isDirectory()) { if (n !== 'node_modules' && n !== '.git') walk(p); }
      else if (/\.(md|json)$/.test(n)) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** 规则面正文（AGENTS.md + 规范/*.md）→ { exact: Map(归一化行 -> "文件:行"), fuzzy: [{text,sh,where}] } */
function ruleProseIndex(root) {
  const exact = new Map();
  const fuzzy = [];
  const files = [path.join(root, 'AGENTS.md')].concat(walkMd(path.join(root, '规范')));
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    for (const p of proseLines(f)) {
      const where = path.relative(root, f) + ':' + p.line;
      if (!exact.has(p.text)) { exact.set(p.text, where); fuzzy.push({ text: p.text, sh: shingles(p.text), where }); }
    }
  }
  return { exact, fuzzy };
}

/** 字符 2-gram 集合（去掉标点与空白，中文按双字滑窗） */
function shingles(s) {
  const t = s.replace(/[`*_()（）【】\[\]：:,，。.、;；!！?？"'\/|\-]/g, '').toLowerCase();
  const set = new Set();
  for (let i = 0; i + 2 <= t.length; i++) set.add(t.slice(i, i + 2));
  return set;
}

/** 两个 shingle 集合的 Jaccard 相似度 */
function jaccard(a, b) {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

// 近似层的阈值：0925 实测 12 条 skill × 9 本册，>=0.60 只有 1 条且是真重复、0 误报；
// 再往下就会把"同领域共享术语"的两行也算进来，所以只提示、不判负。
// ---------------------------------------------------------------- R8b：改写式重述（跨行中文窗口，1008 起判负）
// R8a 只比"逐字相同的整行"——同一句话换个断句、多塞两个字就静默漏过。1008 实测：media-publish.md／
// backfill.md／example_b.md／SKILL.md 与示例企业B册之间共有 23 处这种重述（R8a 一条没报），收口成指针后归零。
// 判据：逐行取中文连续串的 14 字滑窗；豁免＝fenced code 块、**反引号内字面量**（命令/路径/正则/UI 固定文案＝引用）、指针行、搬册标记（DUP_EXEMPT）。
// 阈值：同一个 skill 文件里有 >=2 行重述才判负（单位＝被重述的 skill 行，跨册不重复计数；旧措辞「对同一本册命中 >=2 个行对」1008 已修正）。
// 定 2 的依据＝1008 标定：收口后残留全是 1 行级（同领域共享术语），而收口前那批是 8/6/5/5/3 行 ⇒ 2 既零误报又能全抓。
// ⚠ 指针豁免只认"指针句式"（1008 二次收紧：初版含单字「见」，把 example_b.md 与 example_b-25-daily.md 两处真重述一起豁免掉了——含「见」不等于这行是指针）。
//   改这里必须重新标定，别只改判据不校准。阈值与窗口长度只在本文件这一处定义。
const DUP_WINDOW = 14;
const R8B_MIN_PAIRS = 2;
const POINTER_HINT = /(正文见|正文在|正文＝|细则见|细则全在|判据见|规程见|机制见|口径见|做法见|规则见|定义见|成因.*见|详见|参见|见 `|见「|见『|正本|不复述|不复制|别再往|指针|已搬|为准|锚点|只回答|分工)/;

/** 一个 md 文件的中文窗口 → Map(窗口 -> 首次出现行号)；代码块与指针行、搬册标记不计 */
/** 反引号内＝引用（命令、路径、正则、UI 固定文案）。按 AGENTS.md「代码块里两处都给同一条命令也不算」的同一条精神，从比对面剔除。 */
function stripInlineLiterals(raw) {
  return String(raw).replace(/`[^`]*`/g, " ");
}

function dupWindows(file) {
  const lines = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  if (lines[0] && lines[0].trim() === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) start = end + 1;
  }
  const out = new Map();
  let inFence = false;
  for (let i = start; i < lines.length; i++) {
    const raw = String(lines[i]);
    if (/^\s*(```|~~~)/.test(raw)) { inFence = !inFence; continue; }
    if (inFence || POINTER_HINT.test(raw) || DUP_EXEMPT.test(raw)) continue;
    const stream = (stripInlineLiterals(raw).match(/[\u4e00-\u9fff]+/g) || []).join("");
    for (let k = 0; k + DUP_WINDOW <= stream.length; k++) {
      const w = stream.slice(k, k + DUP_WINDOW);
      if (!out.has(w)) out.set(w, i + 1);
    }
  }
  return out;
}

/** 规则面窗口索引：Map(窗口 -> {line, where})，同一窗口只记首次出现的册行 */
function ruleWindowIndex(root) {
  const idx = new Map();
  const files = [path.join(root, "AGENTS.md")].concat(walkMd(path.join(root, "规范")));
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    const rel = path.relative(root, f);
    for (const [w, ln] of dupWindows(f)) if (!idx.has(w)) idx.set(w, { line: ln, where: rel + ":" + ln });
  }
  return idx;
}

// 近似层（整行 Jaccard）的阈值沿用 0925 标定；R8b 用的是窗口行对计数，两套判据各管一层。
const NEAR_DUP_AT = 0.60;

/** 真实环境的上下文 */
function realCtx() {
  return {
    root: WS_ROOT,
    home: path.resolve(process.env.USERPROFILE || process.env.HOME || ''),
    label: '真实环境',
  };
}

/** 从 ctx 派生出各条路径 */
function paths(ctx) {
  return {
    agents: path.join(ctx.root, 'AGENTS.md'),
    book: path.join(ctx.root, '规范', '记忆与规则维护.md'),
    canon: path.join(ctx.root, '.workbuddy', 'skills'),
    mirror: path.join(ctx.root, '.agents', 'skills'),
  };
}

/** 扫一个 skill 容器目录 → [{dir, name, fmName, hasSkillMd}]；目录不存在 → null */
function scanSkills(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  let st;
  try { st = fs.statSync(dir); } catch (e) { return null; }
  if (!st.isDirectory()) return null;
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    let s;
    try { s = fs.lstatSync(p); } catch (e) { continue; }
    // 子项 junction 不算（0914 实测：按 isDirectory() 过滤的遍历器会跳过它）
    if (!s.isDirectory()) continue;
    const mdPath = path.join(p, 'SKILL.md');
    const hasSkillMd = fs.existsSync(mdPath);
    let fmName = null;
    if (hasSkillMd) {
      const m = fs.readFileSync(mdPath, 'utf8').match(/^name:[ \t]*(.+?)[ \t]*$/m);
      if (m) fmName = m[1].replace(/^["']|["']$/g, '');
    }
    out.push({ dir, name, fmName, hasSkillMd });
  }
  return out;
}

/** 用户级位点：枚举 home 下 .qoder* / .agents* 里真实存在的 skills 目录 */
function userSkillDirs(home) {
  const found = [];
  if (!home || !fs.existsSync(home)) return found;
  let names;
  try { names = fs.readdirSync(home); } catch (e) { return found; }
  for (const name of names) {
    if (!/^\.(qoder|agents)/.test(name)) continue;
    const p = path.join(home, name, 'skills');
    try { if (fs.statSync(p).isDirectory()) found.push(p); } catch (e) { /* 没有 skills 子目录 */ }
  }
  // 1019 加：OpenCode/OpenChamber 的部署点（opencode-client-config 的部署目标）。这里装的 skill
  // 先前既不在 .qoder* 枚举里、也不在仓内扫描面里——不枚举它就等于「漏登记也全绿」。
  const oc = path.join(home, '.config', 'opencode', 'skills');
  try { if (fs.statSync(oc).isDirectory()) found.push(oc); } catch (e) { /* 未部署 */ }
  return found;
}

/** R6②：枚举 skill 容器目录树里**任意层级**的备份形态文件 → [{file, rel}]。
 *  只扫容器本身（仓内 .workbuddy/skills 与用户级 skills 容器）；留底位是它们的兄弟目录，天然不在面内。 */
function findBackupFiles(containers) {
  const out = [];
  const walk = (dir) => {
    let st;
    try { st = fs.statSync(dir); } catch (e) { return; }
    if (!st.isDirectory()) return;
    for (const n of fs.readdirSync(dir)) {
      const p = path.join(dir, n);
      let s;
      try { s = fs.lstatSync(p); } catch (e) { continue; }
      if (s.isDirectory()) { walk(p); continue; }
      if (BACKUP_RE.test(n)) out.push({ file: p });
    }
  };
  for (const c of containers) walk(c);
  return out;
}

/** 读登记处表格，只认 `## …机器级 skill 登记处…` 那一节；整节不存在 → null
 *  → [{name, machines:{all,labels}}]；「哪台机实装」列按表头文字定位（列序变了也不用改代码） */
function readRoster(file, sectionName) {
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s/.test(l) && l.includes(sectionName));
  if (start < 0) return null;
  const rows = [];
  let mIdx = -1;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^##\s/.test(l)) break;
    if (!/^\|/.test(l)) continue;
    const cells = l.split('|').map((c) => c.trim());
    if (/skill\s*名/.test(cells[1] || '')) {                       // 表头行：先记下实装列在第几格
      mIdx = cells.findIndex((c) => /哪台机|实装/.test(c));
      continue;
    }
    const cell = cells[1] || '';
    if (!cell || /^:?-+:?$/.test(cell)) continue;
    const name = cell.replace(/^`+|`+$/g, '').trim();
    if (!name) continue;
    rows.push({ name, machines: parseMachines(mIdx > 0 ? cells[mIdx] : '') });
  }
  return rows;
}


function analyze(ctx) {
  const P = paths(ctx);
  const issues = [];
  const notes = [];
  const oks = [];

  const agentsTxt = fs.existsSync(P.agents) ? fs.readFileSync(P.agents, 'utf8') : null;
  if (!agentsTxt) issues.push('AGENTS.md 读不到：' + P.agents + '（现役清单的登记正本在它里面）');

  const canonAll = scanSkills(P.canon) || [];
  const canon = canonAll.filter((s) => s.hasSkillMd);
  if (!canon.length) issues.push('仓内正本目录 .workbuddy/skills 下没有带 SKILL.md 的 skill');
  oks.push(`仓内正本 ${canon.length} 条：${canon.map((s) => s.name).join(' / ') || '（空）'}`);

  const uDirs = userSkillDirs(ctx.home);
  const userAll = [];
  for (const d of uDirs) for (const s of (scanSkills(d) || [])) userAll.push(s);
  const user = userAll.filter((s) => s.hasSkillMd);
  if (!uDirs.length) {
    notes.push(`ℹ 用户级 skill 位点在 ${ctx.home || '(HOME 未解析)'} 下一个都没找到 ⇒ 本机未装机器级 skill（换机/新装机的正常态，不算问题）`);
  } else {
    oks.push(`用户级位点 ${uDirs.length} 处、实装 ${user.length} 条：${user.map((s) => s.name).join(' / ') || '（空）'}`);
  }

  // R1 同名跨层
  const canonNames = new Set(canon.map((s) => s.name));
  for (const s of user) {
    if (!canonNames.has(s.name)) continue;
    const cp = path.join(P.canon, s.name, 'SKILL.md');
    const up = path.join(s.dir, s.name, 'SKILL.md');
    let drift = '无法比对';
    try { drift = fs.readFileSync(cp, 'utf8') === fs.readFileSync(up, 'utf8') ? '内容尚一致' : '内容已漂'; } catch (e) { /* 读不到 */ }
    issues.push(`R1 同名两份并存：「${s.name}」仓内 ${cp} ＋ 用户级 ${up}（${drift}）⇒ 收口成一处：工作空间级就搬进仓内并登记 AGENTS.md，机器级就删仓内那份并登记名册`);
  }

  // R2 仓内漏登记：必须落在 AGENTS.md 的「现役…」清单段内，正文别处提到不算
  const allNames = [...new Set([...canon.map((s) => s.name), ...user.map((s) => s.name)])];
  const rosterSeg = agentsRosterSegment(agentsTxt);
  if (agentsTxt && !rosterSeg) {
    issues.push('R2 现役清单段定位失败：AGENTS.md 里找不到「含 skill 归档约定 且带名单引导语 现役（／现役：」的那一行⇒ 登记正本不可解析（那一行要写成「…现役（…）：`a`／`b`。」的形状）');
  }
  for (const s of canon) {
    if (rosterSeg && !rosterSeg.includes(s.name)) {
      issues.push(`R2 仓内 skill「${s.name}」不在 AGENTS.md 现役清单段里——漏登记（名字只在正文别处出现不算，如「未登记」清单里被点名）`);
    }
  }

  // 登记处 + R3
  const roster = readRoster(P.book, BOOK_SECTION);
  if (roster === null) {
    issues.push(`R3 登记处缺失：${P.book} 里找不到「## …${BOOK_SECTION}…」这一节 ⇒ 机器级 skill 无处登记（先补该节）`);
  }
  const rosterSet = new Set((roster || []).map((r) => r.name));
  for (const s of user) {
    if (!rosterSet.has(s.name)) {
      issues.push(`R3 用户级 skill「${s.name}」(${path.join(s.dir, s.name)}) 未登记在 规范/记忆与规则维护.md「${BOOK_SECTION}」表里——不进 git、不进整体包，换机即丢且没人知道有它`);
    }
  }

  // R4 名册过期（分机器）
  const userNames = new Set(user.map((s) => s.name));
  const label = machineLabel(ctx.home);
  const skipped = [];
  for (const row of roster || []) {
    const claimsHere = row.machines.all || !label
      ? true : row.machines.labels.includes(label);
    if (!claimsHere) {
      skipped.push(`${row.name}（登记为 ${row.machines.labels.join('/')} 实装）`);
      continue;
    }
    if (!userNames.has(row.name) && !canonNames.has(row.name)) {
      const who = row.machines.all ? '两台或未标注' : row.machines.labels.join('/');
      issues.push(`R4 登记处列了「${row.name}」且声明${who}要实装，但本机用户级位点没有——名册过期或换机后未重建（该位点不进 git，装没装只能现查）`);
    }
  }
  if (skipped.length) {
    notes.push(`ℹ 跨机跳过 ${skipped.length} 条：${skipped.join('、')} —— 本机（${label || '未识别'}）不查它们，`
      + `由那台机自己的实装去满足；换机后要复核这一列还准不准`);
  }
  if (!label) {
    notes.push(`ℹ 本机用户目录名不在别名表里（表＝${JSON.stringify(MACHINE_USERS)}）⇒ 实装列不作跳过、全部照查；`
      + `新机器请往 MACHINE_USERS 加一条，别靠标注实装列绕过 R4`);
  }

  // R5 目录名 ≠ frontmatter name
  for (const s of [...canon, ...user]) {
    const p = path.join(s.dir, s.name);
    if (!s.fmName) issues.push(`R5 坏 skill：${path.join(p, 'SKILL.md')} 的 frontmatter 没有 name: 行`);
    else if (s.fmName !== s.name) issues.push(`R5 坏 skill：目录名「${s.name}」≠ frontmatter name「${s.fmName}」(${p})`);
  }

  // R6 备份形态目录混进扫描面（含不带 SKILL.md 的空壳）
  for (const s of [...canonAll, ...userAll]) {
    if (!BACKUP_RE.test(s.name)) continue;
    issues.push(`R6 扫描面里混进备份目录「${s.name}」(${path.join(s.dir, s.name)})${s.hasSkillMd ? '，还带 SKILL.md ⇒ 会被当正经 skill 触发' : '（空壳）'} ⇒ 留底件一律移出扫描面`);
  }

  // R6② 文件级：skill 目录树里任何一层的备份形态文件（1008 加；只查目录名时这类会静默漂）
  const bakFiles = findBackupFiles([P.canon, ...uDirs]);
  for (const b of bakFiles) {
    const inUser = uDirs.some((d) => b.file.startsWith(d + path.sep) || path.dirname(b.file) === d);
    issues.push(`R6 扫描面里混进备份文件「${path.basename(b.file)}」(${b.file})＝与正本同名两份，必漂（0925 那批 references/ 里的 example_b.md.bak 已漂 17 行还挂在面上）⇒ 移出到留底位 ${inUser ? path.join('~', '.qoder*', 'skills-dedup-backup-<日期>') + '（不进 git，只作回滚）' : '.workbuddy/zcode-backup/skill-retained/<日期>/（入 git、随整体包）'}`);
  }

  // R7 现役清单只能有一处正本（0925：同一张名单一天内出现过 3 份——AGENTS.md / 记忆册 / 运维册，
  //   后两份都是"没有校验器的那一层"，check_rule_integrity 对册子只查畸形行、C3 只看 AGENTS.md）
  const rosterDup = findDuplicateRosters(ctx.root, allNames);
  for (const d of rosterDup) {
    issues.push(`R7 现役清单出现了第二份：${d.rel} 第 ${d.line} 行一行里枚举了 ${d.names.length} 个 skill 名（${d.names.slice(0, 3).join('／')}…）⇒ 名单只允许 AGENTS.md 那一行，其余改成指针`);
  }

  // R8 skill 正文不得重述规则册正文：R8a＝逐字整行（0925 定），R8b＝跨行窗口抓改写式（1008 定，判负）
  const ruleWin = ruleWindowIndex(ctx.root);
  const ruleProse = ruleProseIndex(ctx.root);
  const nearDup = [];
  for (const s of [...canon, ...user]) {
    for (const f of walkMd(path.join(s.dir, s.name))) {
      for (const p of proseLines(f)) {
        const where = ruleProse.exact.get(p.text);
        if (where) {
          issues.push(`R8a 正文重复：${path.relative(ctx.root, f)}:${p.line} 与规则册 ${where} 逐字相同（前 40 字：${p.text.slice(0, 40)}…）⇒ 同一件事只允许一处正文，skill 侧改成指针（或反过来，看哪边是该事实的正本）`);
          continue;
        }
        const sh = shingles(p.text);
        let best = null;
        for (const r of ruleProse.fuzzy) {
          const sim = jaccard(sh, r.sh);
          if (sim >= NEAR_DUP_AT && (!best || sim > best.sim)) best = { sim, r };
        }
        if (best) nearDup.push(`ℹ R8a 近似候选 ${best.sim.toFixed(2)}：${path.relative(ctx.root, f)}:${p.line} ↔ ${best.r.where}｜${p.text.slice(0, 34)}…`);
      }
    }
  }

  // R8b：跨行窗口——skill 文件与规则册共享 >=R8B_MIN_PAIRS 个行对即判负（改写式重述）
  for (const s of [...canon, ...user]) {
    for (const f of walkMd(path.join(s.dir, s.name))) {
      const pairs = new Map();
      for (const [w, ln] of dupWindows(f)) {
        const hit = ruleWin.get(w);
        if (!hit) continue;
        const key = String(ln);   // 单位＝被重述的 skill 行；同一行在多本册各命中一次不能算两遍
        if (!pairs.has(key)) pairs.set(key, { line: ln, where: hit.where, w });
      }
      if (pairs.size < R8B_MIN_PAIRS) continue;
      const list = [...pairs.values()];
      const books = [...new Set(list.map((x) => x.where.split(":")[0]))].join("／");
      issues.push(`R8b 改写式重述：${path.relative(ctx.root, f)} 与规则册 ${books} 有 ${pairs.size} 行重述共享 ${DUP_WINDOW} 字窗口（例：L${list[0].line} ↔ ${list[0].where}「${list[0].w}」）⇒ 同一件事只允许一处正文；重的那侧改成带节名的指针（指针行与代码块已豁免，阈值见本文件 R8B_MIN_PAIRS）`);
    }
  }
  // R9 旧术语裸用守卫（1103 外部机口径）：skill 是给会话读的口径面，裸用旧称＝把上一代的机器划分
  //   当现行教给下一个会话。允许两种形态：①同行自带历史/兼容标记；②在反引号里（文件名、现行计划
  //   任务名如 `PublishCenter-DeployHttp`（旧名 `WorkBuddy-DeployHttp`）＝字面量引用，剔除口径与 R8b stripInlineLiterals 同源）。
  const TERM_RE = /客户机|内部机|WorkBuddy-|WorkbuddyWorkSpace/;
  const TERM_ALLOW = /旧名|旧称|历史|兼容|退役|已作废|迁移前|不作现行值/;
  for (const s of [...canon, ...user]) {
    for (const f of walkSkillFiles(path.join(s.dir, s.name))) {
      const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
      lines.forEach((raw, i) => {
        const prose = stripInlineLiterals(raw);
        if (!TERM_RE.test(prose) || TERM_ALLOW.test(prose)) return;
        const m = prose.match(TERM_RE);
        issues.push(`R9 旧术语裸用：${path.relative(ctx.root, f)}:${i + 1} 把「${m[0]}」当现行词，同行无历史/兼容标记、也不在反引号字面量内（1103 口径＝统称外部机／具体机器说示例企业A机·示例企业D机）`);
      });
    }
  }

  if (nearDup.length) notes.push('ℹ 整行相似度 >=0.60 的近似候选（比 R8b 更宽、噪声更大，只提示不判负；判定同一事实写了两遍请用 R8b）：\n     · ' + nearDup.slice(0, 8).join('\n     · ') + (nearDup.length > 8 ? `\n     · …另有 ${nearDup.length - 8} 条` : ''));

  // 镜像位必须是指回正本的整目录 junction（与 selfcheck「1e」同判据，这里只兜实体副本这一种）
  if (fs.existsSync(P.mirror)) {
    try {
      if (!fs.lstatSync(P.mirror).isSymbolicLink()) {
        issues.push(`镜像位 ${P.mirror} 是实体目录而非整目录 junction ⇒ 会出现两份各自漂的正本（selfcheck「1e」同判据）`);
      }
    } catch (e) { /* lstat 失败交给 1e */ }
  }

  return { issues, notes, oks, stats: { canon: canon.length, user: user.length, roster: (roster || []).length, uDirs: uDirs.length } };
}

function report(ctx) {
  const r = analyze(ctx);
  console.log(`===== skill 名册对账（${ctx.label}）=====`);
  console.log(`  root = ${ctx.root}`);
  console.log(`  home = ${ctx.home || '(未解析)'}`);
  console.log(`  本机标签 = ${machineLabel(ctx.home) || '未识别（⇒ 实装列不生效，全部照查）'}`);
  for (const l of r.oks) console.log('  · ' + l);
  for (const l of r.notes) console.log('  ' + l);
  for (const l of r.issues) console.log('  ⚠ ' + l);
  console.log(`\n结果：${r.issues.length ? `问题 ${r.issues.length} 处` : '✅ 两层登记与本机实装一致'}`);
  return r;
}

// ---------------------------------------------------------------- 夹具自测

function w(file, txt) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, txt, 'utf8');
}
function fixtureSkill(base, name, body) {
  w(path.join(base, name, 'SKILL.md'), `---\nname: ${name}\ndescription: 夹具\n---\n\n${body || '正文'}\n`);
}

function selftest() {
  const tmp = path.join(WS_ROOT, '临时文件', 'probe_skill_roster_' + new Date().toISOString().slice(5, 10).replace('-', ''));
  const canonDir = path.join(WS_ROOT, '.workbuddy', 'skills');
  const before = fs.existsSync(canonDir) ? fs.readdirSync(canonDir).length : -1;
  const rows = [];
  let fail = 0;
  let cases = 0;

  const base = (r, h) => {
    fixtureSkill(path.join(r, '.workbuddy', 'skills'), 'alpha');
    // delta 存在的理由：R7 要"一行里枚举 >=3 个已知 skill 名"才算清单副本，只有 alpha/beta 时永远凑不满，
    // 那条断言就成了打不红的死代码（0925 自测时差点就这么交出去）。
    fixtureSkill(path.join(r, '.workbuddy', 'skills'), 'delta');
    // 照 AGENTS.md 真实形状造：行首先出现"现役清单…"四个字，名单在后面的「现役（…」引导语之后
    w(path.join(r, 'AGENTS.md'), '- **skill 归档约定（现役清单的登记正本在这一行）**：新 skill 一律放仓内并同行登记。现役（家数现算）：`alpha`／`delta`（说明）。⚠ 同名两份并存＝各自漂');
    w(path.join(r, '规范', '记忆与规则维护.md'),
      `## ${BOOK_SECTION}（库外位点）\n\n| skill 名 | 位点 | 为什么不进仓 | 哪台机实装 |\n|---|---|---|---|\n| \`beta\` | ~/.qoder*/skills | 讲本机工具链 | 两台 |\n`);
    fixtureSkill(path.join(h, '.qoder-fake', 'skills'), 'beta');
  };

  const run = (label, build, expectTag, expectGreen, expectNote) => {
    fs.rmSync(tmp, { recursive: true, force: true });
    const r = path.join(tmp, 'root');
    // 夹具默认按「公司机」身份跑（home 末段目录名要命中 MACHINE_USERS，否则每条例都多打一行别名提示）
    const h = path.join(tmp, 'home', 'Administrator');
    cases++;
    // builder 可返回一个自建 home 去扮演"另一台机 / 认不出的新机器"
    const homeUsed = build(r, h) || h;
    const out = analyze({ root: r, home: homeUsed, label: '夹具' });
    let hit = expectGreen
      ? out.issues.length === 0
      : out.issues.some((s) => s.includes(expectTag));
    if (expectNote && !out.notes.some((s) => s.includes(expectNote))) hit = false;
    rows.push(`${hit ? 'PASS' : 'FAIL'}  ${label.padEnd(30)} 期望 ${expectGreen ? '✓ 全绿' : '⚠ ' + expectTag}` +
      (expectNote ? ` + ℹ「${expectNote}」` : '') +
      `  实际 ${out.issues.length ? out.issues.map((s) => s.slice(0, 24)).join(' | ') : '无问题'}`);
    if (!hit) fail++;
    const noteRow = out.notes.length ? out.notes[0].slice(0, 70) : '';
    if (noteRow) rows.push(`      └ ${noteRow}`);
  };

  run('基线：两层各自登记齐', base, '', true);
  run('R1 同名跨层并存', (r, h) => { base(r, h); fixtureSkill(path.join(h, '.qoder-fake', 'skills'), 'alpha', '漂了'); }, 'R1', false);
  run('R2 仓内漏登记', (r, h) => { base(r, h); w(path.join(r, 'AGENTS.md'), '- 现役清单被删空了'); }, 'R2', false);
  // 0925 真实踩到的定位坑：别名表那一行同时含「skill 归档约定」与「现役」、却不含名单，
  // 老写法 .find(含两词) 会命中它并把别名残骸当清单正本
  run('R2 清单行被别名表行抢先命中', (r, h) => {
    base(r, h);
    w(path.join(r, 'AGENTS.md'), '| 「发布管线与创作」整节（含「skill 归档约定」各条目的长版正文）| 册内那份标为现役搬入时快照 |');
  }, '定位失败', false);
  // 0925 真实踩到的判据漏洞：名字以"未登记"的身份被点名在正文里，全文 includes() 会误判为已登记
  run('R2 名字只在正文别处出现', (r, h) => {
    base(r, h);
    w(path.join(r, 'AGENTS.md'), '- skill 归档约定：现役（空）。本轮实测用户级多出 alpha 未登记');
  }, 'R2', false);
  run('R3 用户级漏登记', (r, h) => { base(r, h); w(path.join(r, '规范', '记忆与规则维护.md'), `## ${BOOK_SECTION}\n\n| skill 名 | 位点 |\n|---|---|\n`); }, 'R3', false);
  run('R3 登记处整节缺失', (r, h) => { base(r, h); w(path.join(r, '规范', '记忆与规则维护.md'), '## 别的节\n'); }, '登记处缺失', false);
  run('R4 名册过期', (r, h) => { base(r, h); fs.rmSync(path.join(h, '.qoder-fake', 'skills', 'beta'), { recursive: true, force: true }); }, 'R4', false);
  // 实装列三种情形逐个证明：别台机的条目不误报 / 声明两台的仍要报 / 本机认不出时不绕过
  // 三例的共同前提：本机（默认夹具 home = .../Administrator ⇒ 公司机）确实没装 beta
  const dropBeta = (h) => fs.rmSync(path.join(h, '.qoder-fake', 'skills', 'beta'), { recursive: true, force: true });
  const markRoster = (r, cell) => w(path.join(r, '规范', '记忆与规则维护.md'),
                                    `## ${BOOK_SECTION}（库外位点）\n\n| skill 名 | 位点 | 为什么不进仓 | 哪台机实装 ||\n|---|---|---|---|\n| \`beta\` | ~/.qoder*/skills | 讲本机工具链 | ${cell} |\n`);
  run('R4 他机条目跳过不报', (r, h) => { base(r, h); dropBeta(h); markRoster(r, '便携机'); }, '', true, '跨机跳过');
  run('R4 声明两台仍判负', (r, h) => { base(r, h); dropBeta(h); markRoster(r, '两台'); }, 'R4', false);
  run('R4 认不出本机不绕过', (r, h) => {
    base(r, h);
    dropBeta(h);
    markRoster(r, '便携机');
    return path.join(path.dirname(h), 'someone-else');   // home 目录名不在别名表 ⇒ 当新机器看待，不许借实装列绕过
  }, 'R4', false, '不在别名表');
  run('R5 目录名≠frontmatter', (r, h) => { base(r, h); w(path.join(r, '.workbuddy', 'skills', 'gamma', 'SKILL.md'), '---\nname: other-name\n---\n正文\n'); }, 'R5', false);
  run('R6 备份件混进扫描面', (r, h) => { base(r, h); fixtureSkill(path.join(r, '.workbuddy', 'skills'), 'alpha-backup-20260925'); }, 'R6', false);
  // R6② 文件级：references/ 里放一个 .bak-<日期> 必须报红；放进留底位（容器的兄弟目录）必须不报
  run('R6 备份文件混进扫描面（文件级）', (r, h) => {
    base(r, h);
    w(path.join(r, '.workbuddy', 'skills', 'alpha', 'references', 'example_b.md.bak-20260927-stop-cover'), '留底件\n');
  }, 'R6', false);
  run('R6 用户级 skill 内 scripts 的备份文件也报', (r, h) => {
    base(r, h);
    w(path.join(h, '.qoder-fake', 'skills', 'beta', 'scripts', 'verify-sync.sh.bak-20260925-011349'), '留底件\n');
  }, 'R6', false);
  run('R6 留底位内的备份文件不误报', (r, h) => {
    base(r, h);
    w(path.join(r, '.workbuddy', 'zcode-backup', 'skill-retained', '20261008', 'example_b.md.bak-20260927-stop-cover'), '留底件\n');
    w(path.join(h, '.qoder-fake', 'skills-dedup-backup-20261008', 'verify-sync.sh.bak-20260925-011349'), '留底件\n');
  }, '', true);
  // 0925 实测：同一张名单一天内出现过 3 份（AGENTS.md / 记忆册 / 运维册），运维册那份是整节搬入时顺带搬进来的，
  // check_rule_integrity 对该册只查畸形行、C3 只看 AGENTS.md ⇒ 两份副本都在"没有校验器的那一层"。
  run('R7 现役清单出现第二份', (r, h) => {
    base(r, h);
    w(path.join(r, '规范', '发布管线运维.md'), '- **skill 归档约定**：现役清单：`alpha`／`beta`／`delta`。\n');
  }, 'R7', false);
  // R8：把规则册的一行原样抄进 skill ⇒ 必须报红。行必须 >=30 字符且不含 DUP_EXEMPT 关键词。
  run('R8 正文逐字重述规则册', (r, h) => {
    base(r, h);
    w(path.join(r, '规范', '发布管线运维.md'), '本行是规则册里的一段判据说明，用于验证 R8 能抓到逐字重述的情况，长度必须超过三十个字符阈值。\n');
    w(path.join(r, '.workbuddy', 'skills', 'alpha', 'references', 'dup.md'), '---\nname: alpha-ref\n---\n\n本行是规则册里的一段判据说明，用于验证 R8 能抓到逐字重述的情况，长度必须超过三十个字符阈值。\n');
  }, 'R8', false);
  // 反向：代码块里出现同样的命令行不该判负（两处都该给出同一条校验命令，那是好事不是重复）
  // R8b：换个说法重述同一事实（跨行 14 字窗口共享 >=2 个行对）必须判负
  run('R8b 改写式重述判负', (r, h) => {
    base(r, h);
    w(path.join(r, '规范', '发布管线运维.md'), '生成数量输入框属于受控输入，直接赋值会被页面框架同步重置回默认值，提交前必须断言填入数量与打算提交的数量相等。\n文章列表一页只有二十行，任何当天篇数或当天编号的采集都必须翻页，不翻页会得到两种看起来像缺陷的假象。\n');
    w(path.join(r, '.workbuddy', 'skills', 'alpha', 'references', 'para.md'), '---\nname: alpha-ref\n---\n\n第一步：生成数量输入框属于受控输入，直接赋值会被页面框架同步重置回默认值；提交前断言填入数量。\n第二步：文章列表一页只有二十行，任何当天篇数或当天编号的采集都必须翻页，否则会有两种假象。\n');
  }, 'R8b', false);
  run('R8b 指针行不误报', (r, h) => {
    base(r, h);
    w(path.join(r, '规范', '发布管线运维.md'), '生成数量输入框属于受控输入，直接赋值会被页面框架同步重置回默认值，提交前必须断言填入数量与打算提交的数量相等。\n');
    w(path.join(r, '.workbuddy', 'skills', 'alpha', 'references', 'ptr.md'), '---\nname: alpha-ref\n---\n\n正文见 规则册关于生成数量输入框属于受控输入，直接赋值会被页面框架同步重置回默认值那一句。\n');
  }, '', true);
  run('R8 代码块内同命令不误报', (r, h) => {
    base(r, h);
    w(path.join(r, '规范', '发布管线运维.md'), '跑这个：\n\n```\nruntime\\node\\node.exe publish-pipeline\\scripts\\check_skill_roster.js --selftest 逐例证明每条断言都能红\n```\n');
    w(path.join(r, '.workbuddy', 'skills', 'alpha', 'references', 'same.md'), '---\nname: alpha-ref\n---\n\n```\nruntime\\node\\node.exe publish-pipeline\\scripts\\check_skill_roster.js --selftest 逐例证明每条断言都能红\n```\n');
  }, '', true);
  run('R7 正文互相点名不误报', (r, h) => {
    base(r, h);
    w(path.join(r, '规范', '发布管线运维.md'), '细节见 skill `alpha`；另可参考 `beta`。\n');   // 只 2 个、且无"现役/清单"字样 ⇒ 不该报
  }, '', true);
  // R9（1103）：旧术语守卫的正反夹具——裸用判负 / 历史标记与反引号字面量（文件名、现行任务名）不误报
  run('R9 客户机内部机裸用判负', (r, h) => {
    base(r, h);
    w(path.join(r, '.workbuddy', 'skills', 'alpha', 'references', 'terms.md'),
      '这批稿子发到客户机上跑，内部机也要同步一份，两边都走同一条热修通道按日执行。\n');
  }, 'R9', false);
  run('R9 WorkBuddy- 裸用判负', (r, h) => {
    base(r, h);
    w(path.join(r, '.workbuddy', 'skills', 'alpha', 'references', 'terms2.md'),
      'WorkBuddy-OldChannel 每晚推一次包到对面机器，这条通道别动它照旧运行即可。\n');
  }, 'R9', false);
  run('R9 历史标记同行不误报', (r, h) => {
    base(r, h);
    w(path.join(r, '.workbuddy', 'skills', 'alpha', 'references', 'terms3.md'),
      '旧称客户机的通道已迁为外部机口径，内部机旧称同样作废，别再按旧划分排班。\n');
  }, '', true);
  run('R9 反引号文件名不误报', (r, h) => {
    base(r, h);
    w(path.join(r, '.workbuddy', 'skills', 'alpha', 'references', 'terms4.md'),
      '使用说明正本＝`产物库/文档/示例企业D-客户机GEO热修使用说明-20261008.md`，照原名引用不改名。\n');
  }, '', true);
  run('R9 现行任务名字面量不误报', (r, h) => {
    base(r, h);
    w(path.join(r, '.workbuddy', 'skills', 'alpha', 'references', 'terms5.md'),
      'sync 有公司机误跑闸（检测到计划任务 `PublishCenter-DeployHttp`（旧名 `WorkBuddy-DeployHttp`）就退出三），公司机上不能直跑。\n');
  }, '', true);
  // ℹ 分支：用户级位点整体不存在（换机/新机常态）⇒ 只提示、不判负。
  // ⚠ 不能拿 base 删掉 home 来测——名册里还列着 beta，会正确触发 R4（那是 R4 的功劳，不是本例）。
  run('ℹ 用户级位点整体不存在', (r, h) => {
    fixtureSkill(path.join(r, '.workbuddy', 'skills'), 'alpha');
    w(path.join(r, 'AGENTS.md'), '- skill 归档约定：现役（家数现算）：`alpha`。');
    w(path.join(r, '规范', '记忆与规则维护.md'), `## ${BOOK_SECTION}\n\n| skill 名 | 位点 |\n|---|---|\n`);
    fs.mkdirSync(h, { recursive: true });
  }, '', true, '用户级 skill 位点');

  // 1019：新增用户级位点 ~/.config/opencode/skills（opencode-client-config 的部署目标）。
  // 不逼出分支就是死代码——用假 HOME 逐例证明 R3/R4 在新位点上同样能红、能绿。
  const cfgSkill = (h, n) => fixtureSkill(path.join(h, '.config', 'opencode', 'skills'), n);
  const bookWithCfg = (r, ...names) => w(path.join(r, '规范', '记忆与规则维护.md'),
    '## ' + BOOK_SECTION + '（库外位点）\n\n| skill 名 | 位点 | 讲的是什么 | 为什么不进仓 | 哪台机实装 |\n|---|---|---|---|---|\n'
    + names.map((n) => '| `' + n + '` | ~/.config/opencode/skills | 讲本机工具链 | 部署点 | 两台 |\n').join(''));
  run('R3 .config/opencode 位点漏登记', (r, h) => {
    base(r, h);
    cfgSkill(h, 'epsilon');
  }, 'R3', false);
  run('R3/R4 .config/opencode 位点已登记 → 全绿', (r, h) => {
    base(r, h);
    cfgSkill(h, 'epsilon');
    bookWithCfg(r, 'beta', 'epsilon');
  }, '', true);
  run('R4 .config/opencode 名册过期也判负', (r, h) => {
    base(r, h);
    bookWithCfg(r, 'beta', 'epsilon');
  }, 'R4', false);

  fs.rmSync(tmp, { recursive: true, force: true });
  const residue = fs.existsSync(tmp);
  const after = fs.existsSync(canonDir) ? fs.readdirSync(canonDir).length : -1;

  console.log('===== 夹具自测（假 root + 假 HOME，不碰真实环境）=====');
  for (const row of rows) console.log('  ' + row);
  console.log(`  清理：${residue ? 'RESIDUE ' + tmp : '夹具已删'}｜仓内正本条目数 动手前 ${before} / 清理后 ${after}${before === after ? ' ✅' : ' ⚠ 不等，立刻停手排查'}`);
  const ok = fail === 0 && !residue && before === after;
  console.log(`\n结果：${cases} 例（打印 ${rows.length} 行，含 └ 提示行），未达期望 ${fail} 例 ⇒ ${ok ? '每条断言都真能红' : '有分支打不出来，别信它的绿灯'}`);
  process.exit(ok ? 0 : 1);
}

if (SELFTEST) selftest();
else process.exit(report(realCtx()).issues.length ? 1 : 0);
