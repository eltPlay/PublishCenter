// rule-checks.js —— 规则文件完整性检查的**唯一**实现，被两处共用：
//   ① publish-pipeline/scripts/check_rule_integrity.js（命令行体检）
//   ② publish-pipeline/scripts/hooks/rule_guard.js（ZCode 钩子，PreToolUse 拦 / PostToolUse 兜底）
// 抽成模块是为了不让「必备规则清单」出现两份——两份必然漂移（0915 同一类事故的教训）。
//
// 两种症状（都真实发生过，见记忆 feedback-edit-insert-rule-pitfall）：
//   A. 畸形行：Edit 只取行首片段时，原行剩余部分被拼到新内容后面，成了以「：」开头的孤立行；
//   B. 规则消失：Edit 取了整行却没写回时，整条规则被删掉（删除不会留畸形行，故必须单独钉）。

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

// 受检文件清单（**唯一一份**，命令行体检与钩子共用；rel 相对工作空间根）
const FILES = [
  { label: 'AGENTS.md（权威核心）', rel: 'AGENTS.md', rules: 'agents' },
  // 1015：规范册不再逐本手写——改成按目录枚举。
  //   原来这 8 行是手抄的，而 1015 起允许「二级分册」（一本拆多本），手抄清单的下一种失效方式就是
  //   **新册静默不受检**（本仓反复踩的「少一个扫描面＝静默失效」）。现在只要在 规范/ 里放一个 .md 就自动进检。
  // 1102 F3：册子不再只查畸形行——每本配「必备小节」清单（见下方 SPEC_REQUIRED）。
  //   原来这里是 rules: null，于是 12 本册子只查畸形行，而**整节被吃掉不留畸形行**（症状 B），
  //   结果「14 个受检文件、问题 0 处、exit 0」看着全绿，其实 12/14 什么都没验。
  //   ⚠ 新加一本册子而忘了配锚点 ⇒ 本文件 checkText 报 ruleSetUnknown、体检判红（fail-closed），
  //   不再是静默降级——「新册静默不受检」正是这条要堵的洞。
  ...fs.readdirSync(path.join(ROOT, '规范')).filter((f) => f.endsWith('.md')).sort()
     .map((f) => ({ label: '规范/' + f, rel: '规范/' + f, rules: 'spec:' + f })),
  { label: '应用侧 .workbuddy/memory/MEMORY.md', rel: '.workbuddy/memory/MEMORY.md', rules: 'appmem' },
].map((f) => ({ ...f, file: path.join(ROOT, f.rel) }));

// A. 正常行首只会是 - / # / | / > / 数字. / 缩进 / 表格分隔 / 空白；
//    行首直接出现标点或「作废」标记 = 上一条规则被截断的残骸
const ORPHAN_RE = /^[：:；;，,。、）)】」』%]|^(~~\*\*作废|\*\*作废)/;

// B. 骨架规则标记：这些句子消失了说明编辑吃掉了整条规则（而非改写）
//    ⚠ 键名必须与调用方传的 ruleSet 一致；对不上要**报错**，不许静默跳过
//    （本族毛病最阴的一面：检查没生效却印出「0 项齐备」的假绿，校验脚本第一版就栽在这）
//    ⚠ 标记要取**该规则正文里字面唯一**的长句：用「产物输出规则」这类**节名**会出事——
//      节名在别处被引用（如"见文首「本文件的分册结构」"），规则删了标记仍在，检测就瞎了。
//      0915 实测：9 项里 4 项非唯一，正反测试当场抓到（删了规则仍报"齐备"）。
//      改清单后请跑 check_rule_integrity.js 看输出里的「非唯一」提示。
//      ⚠ 册子例外：见下方 SPEC_REQUIRED 的注释——册子的失效方式是**整节消失**，锚 `## 标题` 正好对上。
const REQUIRED = {
  agents: [
    '未验证的猜测要标「待验证」，不得写成定论',   // == 「定论必须带证据」那条规则（0915 被误删过一次，且原用短语已被新条目引用导致检测失效）
    '修正旧记忆时，必须在旧条目上就地标注',
    '规则必须可机器校验',
    '三处记忆各管一段',
    '记忆索引只放短指针',
    '分册结构（0915 起：核心 +',                  // == 「本文件的分册结构」节（节名本身被引用 2 次，故取副标题）
    '旧节名 → 新位置',
    '所有 AI 生成的产物统一输出到',               // == 「产物输出规则」节
    '总结经验/教训时，第一时间更新本文件',       // == 「经验沉淀约定」节
    '体积上限 30 KB',                            // == 「规则只能写进 30 KB 预算」那条（0924 由「硬上限 100 KB」改线，旧标记已随 ZCode 卸载作废）
  ],
  appmem: [
    'AGENTS.md 为权威',
    '知识库与口径',
    '硬资质',
    '消除"AI 味"：忌模板化开头结尾',              // == 「写稿铁律」第 1 条（"写稿铁律"四字被引用 3 次）
    '细节去这些地方看，本文件不再抄',            // == 「历史定论索引」节
  ],
};

// 规范册的必备小节（1102 F3 立）。键名 = 'spec:' + 文件名，由 FILES 枚举时拼出来。
//
// 为什么锚点取 **`## 标题`** 而不是正文长句：册子的失效方式和 AGENTS.md 不同——册子是「整节被
// Edit 吃掉」（搬册/剪裁时把一节连同标题一起删掉），症状是**页面上什么都没少、只是没了那一节**，
// 畸形行检查看不见（删除不留残骸）。锚定标题行正好对着这个症状，而且标题里带 `## ` ⇒ 只匹配真
// 标题，不会命中目录行、指针行、别名表（那三种都不带 `## `，实测每本 3~6 条全唯一）。
// ⚠ 边界（本轮不做，别当成已覆盖）：标题还在、正文被清空 这一种抓不到。要抓得往每节配正文长句，
//   而正文每天都在改写（每引一句就多一处会漂的字面量），代价大于收益；真出那种事故靠 diff 复核。
// ⚠ 改册名/合并小节时**同批改这里**：锚点找不到就是红，红得对（说明有人删了读者按名字找的那一节）。
// ⚠ 别加「整册体积下限」这类数字：册子只增不减是常态，阈值写死必漂（0908 元规则）。
const SPEC_REQUIRED = {
  'OpenChamber-远程接入与GitHub隧道.md': [
    '## 一、两件事别混', '## 二、服务器侧现状', '## 四、验证命令', '## 五、排障', '## 七、换机/重装恢复清单',
  ],
  'Windows脚本与编码规范.md': [
    '## 现在怎么做', '## 根因逐条', '## COM 调用的两条补充', '## 机器校验',
  ],
  '示例企业A官网发文流程.md': [
    '## 示例企业A官网（example.com）发文流程速记',
  ],
  '发布打包与迁移.md': [
    '## 发布中心增量更新包机制（0907 起，本机=开发机，其他机=部署机）',
    '## 更新包预检、回滚与恢复演练', '## 根目录保留内容', '## 更新提速的两条通道',
    '## 提交与收尾（1029 定，配机器门）',
  ],
  '发布管线-9876与实例.md': [
    '## 9876 授权中心与登录态有效期', '## 窗口策略与空闲实例回收',
    '## 外部托管实例（GEO 后台 9222）', '## 并发隔离（企业 × 平台 端口 + 发布锁）',
    '## 授权流程防早关',
  ],
  '发布管线-发布命令与收尾.md': [
    '## 发布命令与批次编排', '## 发布术语与发布前确认规则', '## 发布收尾：链接汇总表',
  ],
  '发布管线-平台定论.md': [
    '## 各平台定论（搜狐', '## 新增平台接入规范', '## 网易号链路实测', '## 视频号图文',
    '## 软推总纲与配图规则',
  ],
  '发布管线运维.md': [
    '## ⚠ 进程派生管道故障', '## ⚠ 回填/台账的三处', '## 客户机运维通道身份与跨机互斥',
    '## 交付底账与客户接入清单', '## 工作空间可搬迁性与常驻服务',
  ],
  // 1209：Hub 影子接管（示例企业D机 S1）设计正本。锚点取「会整节被吃掉」的核心节。
  '发布中心-Hub影子接管-示例企业D机.md': [
    '## 一、结论与范围', '## 三、Hub publish_task 接口契约', '## 七、影子对比口径',
    '## 九、运行与排障', '## 十、回滚步骤',
  ],
  '各平台写法规范.md': [
    '## 一、配图穿插规则', '## 二、创作总纲', '## 五、AI 标识',
    '## 六、各平台硬性规格与机器校验一览', '## 企业归属与集团口径',
  ],
  '工作空间瘦身整理.md': [
    '## 工作空间每日瘦身整理', '## 0921 用户定：超期归档要真删', '## 1014 用户定：引用保护有期限',
  ],
  '示例企业B-口径与官媒任务.md': [
    '## 示例企业B专项写稿口径', '## 示例企业B · 官媒每日 25 篇任务',
    '## 示例企业B写稿口径 · 0923 起的追加订正',
  ],
  '记忆与规则维护.md': [
    '## 0924 上限改线记录', '## skill 归档约定（0914 起，用户定）', '## 机器级 skill 登记处',
    '## 会话交接插件', '## xlsx 预览插件',
  ],
  // 1210：工作空间维护工具（scan/plan/apply/restore/verify）。锚点只取「删了会出事故」的四节。
  '维护工具-pc-maintenance.md': [
    '## 这个工具管什么', '## 四条硬线', '## apply 受控搬除', '## 已知边界与坑',
  ],
};
Object.keys(SPEC_REQUIRED).forEach((f) => { REQUIRED['spec:' + f] = SPEC_REQUIRED[f]; });

// 受检范围：相对工作空间根的路径 → 用哪份规则清单（null = 只查畸形行）
function ruleSetFor(relPath) {
  const p = relPath.replace(/\\/g, '/');
  if (p === 'AGENTS.md') return 'agents';
  if (p === '.workbuddy/memory/MEMORY.md') return 'appmem';
  if (/^规范\/.+\.md$/.test(p)) {
    // 1102 F3：配了锚点就按锚点查；没配（新册还没登记）返回 null 交给体检判红——
    // 钩子这一侧不拦（它只管「这一笔改动吃没吃掉已有的规则」），体检那一侧必红（见 check_rule_integrity）。
    const key = 'spec:' + p.split('/').pop();
    return REQUIRED[key] ? key : null;
  }
  return undefined; // 不在受检范围
}

// ---------------------------------------------------------------------------
// C. 指令文件加载预算（0916 新增；0924 改线）——「AGENTS.md 上限 30 KB，过线就把整节搬出去」
//    AGENTS.md 是**唯一**会进会话上下文的项目级指令文件，里面每一段都是所有会话的位置成本。
//    0915~0923 用的 100 KB **不是我们的预算**，而是已卸载的 ZCode 客户端写死的硬顶
//    （`D:/ZCode/resources/glm/zcode.cjs` 的 `X3n=100*1024`，超出部分整段丢弃、只留一句
//    "[File truncated]"）。0924 用户重定为 **30 KB**：不再有客户端替我们截断，
//    所以过线要**人工/定时任务主动搬**——整节原样移进 `规范/`，原地留一行指针。
//    这里把阈值与判定做成**唯一实现**，供钩子（写时拦/提醒）、check_instruction_load.js（体检）、
//    runtime/selfcheck.js（每轮体检）三处共用。**别在调用方再写一份数字**——
//    0922~0924 期间 selfcheck 与 test-rule-guard 各留了一份 92 KB，与这里的 88 KB 已经漂开过。
// ---------------------------------------------------------------------------
const HARD_BYTES = 30 * 1024;
// 提醒线：距上限留 2 KB。⚠ **不是**拦阻线——只提醒，避免天天误拦正常编辑。
// 为什么余量按绝对值留 2 KB 而不按 100 KB 时代的 12 KB 比例：预算本身小了 3 倍多，
// 一次编辑写进 AGENTS.md 的段落通常几百到两三千字，2 KB 足够在一次编辑里靠搬册腾位置。
const SOFT_BYTES = 28 * 1024;

function instructionLimit() {
  return { limit: HARD_BYTES, source: '体积预算 30 KB（0924 用户定；旧 100 KB＝已卸载的 ZCode 客户端硬顶）' };
}

function budgetOf(text) {
  const { limit, source } = instructionLimit();
  const bytes = Buffer.byteLength(text, 'utf8');
  return { bytes, limit, source, over: bytes > limit, softHit: bytes > SOFT_BYTES, pct: bytes / limit };
}

const kb = (n) => (n / 1024).toFixed(1) + ' KB';

// 给「撑过了怎么办」的可执行建议（拦回原因与提醒都用它）
function budgetAdvice(b, ctx) {
  const head = ctx || 'AGENTS.md 体积预算';
  if (b.over) {
    return `${head}：这次改动会让 AGENTS.md 变成 ${kb(b.bytes)}，**超过 ${kb(b.limit)} 上限**（${b.source}）——` +
      `它是每次会话都全量装载的文件，超出预算的部分＝所有会话一起付位置成本，而且体积越大、靠后的规则越容易被上下文挤掉。` +
      `改法二选一：①这次改动**不要在 AGENTS.md 里加长段落**，` +
      `把长细则写进 规范/<对应册>.md（或 skill references/），在 AGENTS.md 只留一行指针；` +
      `②确要留在 AGENTS.md，就先搬走等量内容腾位置——先跑 ` +
      `runtime\\node\\node.exe publish-pipeline\\scripts\\check_instruction_load.js 看「可搬章节」建议，` +
      `搬完（整节原样移进 规范/ + 原地留一行指针）再重试本次编辑。`;
  }
  return `${head}：AGENTS.md 现在 ${kb(b.bytes)}，已过 ${kb(SOFT_BYTES)} 提醒线（上限 ${kb(b.limit)}，余量只剩 ${kb(b.limit - b.bytes)}）。` +
    `接着再往它里面加长段落就会撑过上限。建议这次改动改成：长细则放 规范/ 参考册，AGENTS.md 只留一行指针；` +
    `要腾位置跑 runtime\\node\\node.exe publish-pipeline\\scripts\\check_instruction_load.js（会列出最大的可搬章节）。`;
}

// 列出「整节搬走」的候选：按 `## ` 分节算字节数，从大到小。
// ⚠ 两种情况必须标 movable:false，因为**搬走的后果不是一个红，而是一盏没人点的灯**：
//   ① 含必备规则标记（`REQUIRED.agents`）的节——搬走 `check_rule_integrity` 立刻红（0915 踩过）；
//   ② 含 **skill 现役名单那一行**的节——`check_skill_roster.js` 的 R2 与 `check_doc_refs.js` 的 C3
//      都**只在 AGENTS.md 里定位这一行**，而夜间整理归纳的第五步③只要求跑三道校验（体积／完整性／引用），
//      名册那道不在里面 ⇒ 搬走它三道全绿、只有 selfcheck「1e」才红（1021 实测形状）。
//   ⇒ 判据复用 lib/skill-roster.js 的同一个谓词，别在这里抄第二份「现役」正则。
function movableSections(text, topN = 6) {
  const lines = text.split('\n');
  const marks = (REQUIRED.agents || []);
  const secs = [];
  let cur = null;
  lines.forEach((l, i) => {
    if (/^##\s/.test(l)) {
      if (cur) secs.push(cur);
      cur = { title: l.replace(/^##\s*/, '').slice(0, 50), start: i + 1, end: i + 1, lines: [l] };
    } else if (cur) {
      cur.end = i + 1;
      cur.lines.push(l);
    }
  });
  if (cur) secs.push(cur);
  return secs
    .map((s) => {
      const body = s.lines.join('\n');
      const hits = marks.filter((m) => body.includes(m));
      const roster = require('../lib/skill-roster').containsRosterLine(body);
      const reason = hits.length ? '含必备规则标记'
        : (roster ? '含 skill 现役名单登记正本（R2/C3 只读 AGENTS.md，搬走＝三道必跑门禁全绿、只有 selfcheck「1e」才红）' : '');
      return { title: s.title, lines: `${s.start}~${s.end}`, bytes: Buffer.byteLength(body, 'utf8'),
        hits, roster, reason, movable: hits.length === 0 && !roster };
    })
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, topN);
}

// 对一个文件的**文本**做两种检查；text 可以是「模拟编辑后的内容」
function checkText(text, ruleSet) {
  const lines = text.split('\n');
  const orphans = [];
  lines.forEach((l, i) => { if (ORPHAN_RE.test(l)) orphans.push({ n: i + 1, text: l.slice(0, 60) }); });

  const ruleSetUnknown = !!ruleSet && !REQUIRED[ruleSet];
  const list = ruleSet && !ruleSetUnknown ? REQUIRED[ruleSet] : null;
  const missing = list ? list.filter((k) => !text.includes(k)) : [];
  // 标记质量：出现 >1 次说明它在别处也被引用，删除检测会偏弱（诚实报出来，别假装很牢）
  const weak = list ? list.filter((k) => text.split(k).length - 1 > 1) : [];

  return {
    ok: !orphans.length && !missing.length && !ruleSetUnknown,
    orphans,
    missing,
    weak,
    ruleSetUnknown: ruleSetUnknown ? ruleSet : null,
    checkedRules: list ? list.length : 0,
  };
}

// 把检查结果转成人话（拦回原因 / 注入上下文都用它）
function describe(label, res) {
  const bits = [];
  if (res.ruleSetUnknown) bits.push(`规则清单名「${res.ruleSetUnknown}」不存在（配置错误：FILES.rules 与 REQUIRED 键名不一致）`);
  res.orphans.forEach((o) => bits.push(`第 ${o.n} 行是畸形行（行首直接是标点，像是上一条规则被 Edit 截断的残骸）：${o.text}`));
  // 1102 F3：册子的锚点是 \`## 标题\`，文案要按「小节」说，别让读者以为丢的是某一句话
  res.missing.forEach((m) => bits.push(m.startsWith('## ')
    ? `必备小节消失：找不到标题「${m.slice(3)}」（整节被吃掉，不是改写）`
    : `必备规则消失：找不到了「${m}」（整条规则被吃掉，不是改写）`));
  return `${label}：${bits.join('；')}`;
}

// 模拟一次 Edit：old_string 唯一/全部替换；找不到锚点则返回 null（交给工具自己报错）
function simulateEdit(current, { old_string: oldS, new_string: newS, replace_all: all }) {
  if (typeof oldS !== 'string' || typeof newS !== 'string' || !oldS) return null;
  if (!current.includes(oldS)) return null;
  return all ? current.split(oldS).join(newS) : current.replace(oldS, () => newS);
}

// 搬册判据的自测（1021 立）：每条都要能红，也要有一条绿的对照——
// 「静默失效的门禁看着像没坏，其实什么都没验」是本仓的老事故，所以判据自带夹具。
//   runtime\node\node.exe publish-pipeline\scripts\rule-checks.js --selftest
function selftestMovable() {
  const ROSTER = '- **skill 归档约定（现役清单的登记正本在这一行）**：现役（家数现算）：`alpha`／`beta`。对账不许手工。';
  const cases = [
    { name: '红例 含现役名单的节判不可搬（且不是靠 REQUIRED 挡的）',
      text: '# 头\n\n## 甲\n\n- 普通的一条。\n\n' + ROSTER + '\n\n## 乙\n\n- 另一条。\n',
      want: (r) => { const s = r.find((x) => x.title.indexOf('甲') === 0); return s && !s.movable && s.roster && s.hits.length === 0 && /现役名单/.test(s.reason); } },
    { name: '绿例 普通节照旧可搬',
      text: '# 头\n\n## 甲\n\n- 普通的一条规则。\n',
      want: (r) => r.length === 1 && r[0].movable === true && r[0].reason === '' },
    { name: '红例 含必备规则标记的节判不可搬（旧判据没被新判据顶掉）',
      text: '# 头\n\n## 甲\n\n本文件的分册结构（0915 起：核心 + `规范/` 参考册）\n',
      want: (r) => r[0] && !r[0].movable && !r[0].roster && /必备规则标记/.test(r[0].reason) },
    { name: '绿例 只提「skill 归档约定」而没有名单引导语 ⇒ 不误伤（别名表那一行的形状）',
      text: '# 头\n\n## 甲\n\n| 「skill 归档约定」 | 见 `规范/记忆与规则维护.md` |\n',
      want: (r) => r[0] && r[0].movable === true && r[0].roster === false },
  ];
  // 真件复验：现役名单那一行必须被标 ⛔，且**必须存在**（读不到＝登记正本丢了，fail-closed 判红）
  const agents = path.join(ROOT, 'AGENTS.md');
  const atext = fs.existsSync(agents) ? fs.readFileSync(agents, 'utf8') : '';
  cases.push({ name: '真件 AGENTS.md 的现役名单节被标 ⛔（命中数下限 1）',
    text: atext,
    want: (r) => r.filter((x) => x.roster).length >= 1 && r.filter((x) => x.roster && x.movable).length === 0 });
  cases.push({ name: '真件 现役名单节仍含 8 条家数 ⇒ 判据没漂（家数以 `ls .workbuddy/skills` 现算）',
    text: atext,
    want: (r) => {
      const need = fs.readdirSync(path.join(ROOT, '.workbuddy', 'skills')).filter((d) => {
        try { return fs.statSync(path.join(ROOT, '.workbuddy', 'skills', d)).isDirectory(); } catch (e) { return false; }
      });
      const seg = require('../lib/skill-roster').agentsRosterSegment(atext);
      return !!seg && need.every((n) => seg.includes(n));
    } });
  let bad = 0;
  cases.forEach((c) => {
    const got = movableSections(c.text, 50);
    const ok = c.want(got);
    if (!ok) bad++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'} ${c.name}`);
  });
  console.log(`\n结果：${cases.length} 例，未达期望 ${bad} 例`);
  return bad ? 1 : 0;
}

if (require.main === module && process.argv.includes('--selftest')) process.exit(selftestMovable());

module.exports = {
  ROOT, FILES, ORPHAN_RE, REQUIRED, ruleSetFor, checkText, describe, simulateEdit,
  instructionLimit, HARD_BYTES, SOFT_BYTES, budgetOf, budgetAdvice, movableSections,
};
