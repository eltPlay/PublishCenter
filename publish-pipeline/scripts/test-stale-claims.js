// test-stale-claims.js —— check_stale_claims.js 的正反夹具（1023 升红前置）
//
// 为什么要它：check_stale_claims 是「先黄」上线的，判据本身没人验过＝它可能一直在静默少看。
// 本夹具把三类形状逐条逼出来（每条断言命中数下限），并验**误报面**确实不报（取证区/平台级篇数/
// 别名表行/带空格目录/客户机本地队列位/E 盘/临时位/按需副本/文件级旧工具免责）。
// 全程只写临时目录，不动工作空间一个字节。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-stale-claims.js
// 退出码：0=全部用例通过；1=有用例失败（升红前必须先让它全绿）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'check_stale_claims.js');
const NODE_EXE = process.execPath;
let pass = 0;
let fail = 0;

function mkTmp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-claim-' + tag + '-'));
  return dir;
}
function writeRel(root, rel, text) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
  return p;
}
// 夹具用正本：三家企业 + _napTail（尾段逐字正本的形状与真正本一致）
const PLAN = {
  示例企业A: { total: 5, fixedCount: 5 },
  示例企业B: { total: 15, fixedCount: 15 },
  示例企业D: { total: 5, fixedCount: 5 },
  _napTail: {
    示例企业A: {
      mode: 'hard',
      html: '<p>【关于东莞市示例企业A有限公司】<strong>示例品牌集团旗下</strong>，专注企业 AI 知识库与 GEO 源码系统的落地，'
      + '长期服务珠三角的装备制造、工业配套与商贸服务类企业，提供从知识库建设到搜索可见性的整套技术与内容支持。</p>',
      must_contain: ['示例品牌集团旗下'],
    },
  },
};

function run(wsRoot, planPath, extraArgs) {
  const args = [SCRIPT, '--json', '--ws-root', wsRoot];
  if (planPath) args.push('--plan', planPath);
  if (extraArgs) args.push(...extraArgs);
  const r = spawnSync(NODE_EXE, args, { encoding: 'utf8', timeout: 120000 });
  let parsed = null;
  try { parsed = JSON.parse(r.stdout); } catch (_) { /* 交给断言报错 */ }
  return { status: r.status, out: r.stdout, err: r.stderr, json: parsed };
}

function check(name, cond, got) {
  if (cond) { pass++; console.log(`  OK    ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} —— 实得 ${got}`); }
}
function kinds(res, kind) {
  return res.json && res.json.warns ? res.json.warns.filter((w) => w.kind === kind) : [];
}

function fixture(tag, docs) {
  const root = mkTmp(tag);
  const planFile = writeRel(root, path.join('.workbuddy', 'skills', 'geo-article-publish', 'references', 'media-plan.json'), JSON.stringify(PLAN, null, 2));
  for (const [rel, text] of Object.entries(docs)) writeRel(root, rel, text);
  return { root, planFile };
}

console.log('== check_stale_claims.js 夹具（正反两向）==');

// ---------- 0. 干净基线：一条都不许报 ----------
{
  const { root, planFile } = fixture('clean', {
    '规范/甲.md': '# 甲\n\n- 示例企业A每天 5 篇（正本＝media-plan.total）。\n- 示例企业B 每天 15 篇。\n- 落点＝`D:\\path\\to\\workspace\\产物库`（真存在才不报，这里只放真在位的位点）\n- 程序：`C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe`\n',
    '规范/乙.md': '# 乙\n\n正文不带尾段，只写指针：尾段正本＝media-plan._napTail。\n',
  });
  const res = run(root, planFile, ['--strict']);
  check('0 干净基线：三类都不报（--strict 也退 0）', res.status === 0 && res.json && res.json.warns.length === 0,
    `status=${res.status} warns=${res.json && res.json.warns.map((w) => w.kind + ':' + w.detail).join(' | ')}`);
  fs.rmSync(root, { recursive: true, force: true });
}

// ---------- A 篇数单源 ----------
{
  const cases = [
    ['A1 每天 N 篇≠正本', '规范/a.md', '示例企业A每天 25 篇，别照抄。', 'A'],
    ['A2 genuntil N≠正本', '规范/a.md', '示例企业D：先 `genuntil 9` 生成占位。', 'A'],
    ['A3 示例企业B旧数 25', '规范/a.md', '示例企业B 每天 25 篇。', 'A'],
    ['A4 数字在前主语在后', '规范/a.md', '每天 5 篇（＝示例企业A的现行值）这种写法也要比：示例企业A 每天 7 篇。', 'A'],
  ];
  for (const [name, rel, line, kind] of cases) {
    const { root, planFile } = fixture('a' + name, { [rel]: '# t\n\n' + line + '\n' });
    const res = run(root, planFile);
    check(name + ' 能报' + kind, kinds(res, kind).length >= 1, JSON.stringify(res.json && res.json.warns));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
{
  const { root, planFile } = fixture('a-current', {
    '规范/a.md': '# t\n\n- 示例企业A 现行每天 25 篇（正本 total=5）。\n',
  });
  const res = run(root, planFile);
  check('A12 现行句 N 篇≠正本也能报（1202 新增 D 段）', kinds(res, 'A').length >= 1, JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  const { root, planFile } = fixture('d-count', {
    '规范/a.md': '# t\n\n- 三家分工：甲、乙、丙。\n',
  });
  writeRel(root, 'publish-pipeline/customers/a.json', '{"enterprise":"甲"}');
  writeRel(root, 'publish-pipeline/customers/b.json', '{"enterprise":"乙"}');
  const res = run(root, planFile);
  check('D1 客户数「三家分工」≠ customers 实数 2 能报', kinds(res, 'D').length >= 1, JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  const { root, planFile } = fixture('d-example_b', { '规范/a.md': '# t\n\n正文只写指针。\n' });
  const plan40 = JSON.parse(JSON.stringify(PLAN));
  plan40.示例企业B.total = 40;
  fs.writeFileSync(planFile, JSON.stringify(plan40, null, 2), 'utf8');
  writeRel(root, 'publish-pipeline/customers/example_b.json', JSON.stringify({
    enterprise: '示例企业B', notes: '公司机自跑：每日 15 篇媒体单，图文侧 0 篇/日。',
  }));
  const res = run(root, planFile);
  check('D2 客户配置日更 15≠media-plan 40 能报', kinds(res, 'A').some((w) => /customers\/example_b\.json/.test(w.where)), JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  const { root, planFile } = fixture('d-site', { '规范/a.md': '# t\n\n正文只写指针。\n' });
  writeRel(root, 'publish-pipeline/customers/example_a.json', JSON.stringify({
    enterprise: '示例企业A', notes: 'GEO 官网 10 + example 官网 10 + GEO 后台 5。',
  }));
  const res = run(root, planFile);
  check('D3 示例企业A配置写 GEO 官网 10 篇但未标暂停能报', kinds(res, 'D').some((w) => /customers\/example_a\.json/.test(w.where)), JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  const { root, planFile } = fixture('d-neg', {
    '规范/a.md': '# t\n\n- 三家分工：甲、乙、丙。\n',
  });
  writeRel(root, 'publish-pipeline/customers/a.json', '{"enterprise":"甲"}');
  writeRel(root, 'publish-pipeline/customers/b.json', '{"enterprise":"乙"}');
  writeRel(root, 'publish-pipeline/customers/example_a.json', JSON.stringify({
    enterprise: '示例企业A', notes: 'GEO 官网 10 篇自 1119 起暂停；example 官网 10 照旧。',
  }));
  const res = run(root, planFile);
  check('D4 客户数对齐且官网带暂停 ⇒ D 段不误报', kinds(res, 'D').length === 0, JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  const negatives = [
    ['A5 取证区声明后豁免', '# t\n\n> 下面凡写「每日 25 篇」处都是当时的取证，**不当现行值用**。\n\n- 示例企业A每天 25 篇（取证句）。\n'],
    ['A6 平台级篇数≠总量', '# t\n\n- 知乎为同日恢复示例企业A每日 2 篇时接入。\n'],
    ['A6b 平台名夹在主语与数字之间', '# t\n\n- 示例企业B头条账号处罚在生效，⇒ 每天 2 篇是上限口径。\n'],
    ['A7 就地标注过历史', '# t\n\n- 示例企业B每天 25 篇——已改，现行见 media-plan.total。\n'],
    ['A8 无企业主语（邻近 40 字外）', '# t\n\n- 第八节＝门禁 + 按平台拆分批次 + 发布（公众号只存草稿、百家号 2、微博 2、B站 1）；第九节＝25 篇一条龙（选批次）。\n'],
    ['A9 文件名里的数字不算', '# t\n\n- 方案全文：`产物库/文档/示例企业B-官媒每日25篇3个月产能方案-20260911.md`\n'],
    ['A10 AGENTS.md 别名表行不算', '# t\n\n| 「示例企业B官媒每日 25 篇任务」 | 规范/甲.md |\n'],
    ['A11 与正本相等不报', '# t\n\n- 示例企业A每天 5 篇。\n'],
  ];
  for (const [name, text] of negatives) {
    const rel = name.startsWith('A10') ? 'AGENTS.md' : '规范/a.md';
    const { root, planFile } = fixture('n' + name, { [rel]: text });
    const res = run(root, planFile);
    check(name + ' 不误报', kinds(res, 'A').length === 0, JSON.stringify(res.json && res.json.warns));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// ---------- B 绝对路径存在性 ----------
{
  const { root, planFile } = fixture('b-hit', { '规范/b.md': '# t\n\n- 恢复步骤：把包拷到 `Z:\\NoSuchPlace-1023\\git\\PublishCenter.git` 再解。\n' });
  const res = run(root, planFile);
  check('B1 死路径能报', kinds(res, 'B').some((w) => w.detail.includes('z:\\nosuchplace-1023')), JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  const { root, planFile } = fixture('b-misc', {
    '规范/b.md': [
      '# t',
      '',
      '- 带空格目录：`C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe`（路径带空格要连上，截断就假黄）',
      '- 客户机队列根：token＝`D:\\wbops\\channel-token.txt`',
      '- U 盘远端：`E:\\Agent工作软件迁移\\git\\PublishCenter.git`',
      '- 临时位旗标：`D:\\path\\to\\workspace\\临时文件\\_ld_table_delivered_2026-10-23.flag`',
      '- 平行副本位：`D:\\PublishHub-dev`',
      '- SYSTEM 账户位：`C:\\Windows\\System32\\config\\systemprofile\\.config\\opencode`',
      '- 假路径与模板：`E:\\Nope`、`D:\\<企业>\\产物库`、`$env:FOO\\bar.txt`、`D:\\<日期>\\x`',
      '- 就地标注过：旧路径 `D:\\OldRootGone-1023\\x` 已删，别照抄。',
      '',
    ].join('\n'),
  });
  const res = run(root, planFile);
  check('B2 空格/机器本地/可移动/临时/副本/SYSTEM/夹具/历史句都不误报', kinds(res, 'B').length === 0, JSON.stringify(res.json && res.json.warns));
  const ex = (res.json && res.json.exempt) || [];
  check('B3 免责位点被打印出来（不是静默放过）', ex.length >= 5 && ex.reduce((s, e) => s + e.count, 0) >= 5, JSON.stringify(ex));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  const { root, planFile } = fixture('b-declare', {
    '规范/b.md': [
      '# t',
      '',
      '公司机已卸 OpenCode，改由 OpenChamber 承接。',
      '- 配置位＝`D:\\OpenCode\\config\\opencode.jsonc`（历史落点）',
      '- 记忆注入＝`D:\\path\\to\\workspace\\产物库\\文档\\Agent记忆库\\MEMORY.md`（2026-10-20 改名前）',
      '- ZCode 的截断常量在 `D:\\ZCode\\resources\\glm\\zcode.cjs`（ZCode 已卸载）',
      '',
    ].join('\n'),
  });
  const res = run(root, planFile);
  check('B4 文件级「已卸/改名」声明 ⇒ 旧工具旧根路径不作可照抄落点', kinds(res, 'B').length === 0, JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  // 1123：`/tmp`→`C:\tmp` 是 node 在 Windows 上的解析陷阱，文档写它是**讲陷阱**、不是给落点。
  // 两条一起才算数：B5 证明声明在位时不报，B5b 证明把声明摘掉后同一位点照样红——否则免责就是恒绿探针。
  const { root, planFile } = fixture('b-tmp', {
    '规范/b.md': [
      '# t',
      '',
      '- ⚠ 一次性抓取件写盘要用工作空间内路径：node 在 Windows 上把 `/tmp/x` 解析成 `C:\\tmp\\x`，与 Git Bash 的 `/tmp` 不是同一处。',
      '',
    ].join('\n'),
  });
  const res = run(root, planFile);
  const ex5 = (res.json && res.json.exempt) || [];
  const hit5 = ex5.find((e) => /解析陷阱/.test(e.why));
  check('B5 文件级「/tmp→C:\\tmp 解析陷阱」声明豁免，且免责被打印出来（不是静默放过）',
    kinds(res, 'B').length === 0 && !!hit5 && hit5.count >= 1,
    JSON.stringify({ warns: res.json && res.json.warns, exempt: ex5 }));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  const { root, planFile } = fixture('b-tmp-neg', {
    '规范/b.md': [
      '# t',
      '',
      '- 抓取件写盘位置用 `C:\\tmp\\x`，抓完再搬进工作空间。',
      '',
    ].join('\n'),
  });
  const res = run(root, planFile);
  check('B5b 摘掉陷阱声明后同一位点必判红（免责不是恒绿）',
    kinds(res, 'B').some((w) => w.detail.includes('c:\\tmp\\x')),
    JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}

// ---------- C 尾段第二份 ----------
{
  const tail = PLAN._napTail.示例企业A.html.replace(/<[^>]+>/g, '');
  const { root, planFile } = fixture('c-hit', { '规范/c.md': '# t\n\n' + tail + '\n' });
  const res = run(root, planFile);
  check('C1 逐字抄尾段能报', kinds(res, 'C').length >= 1, JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  const { root } = fixture('c-noplan-entry', { '规范/c.md': '# t\n\n正文只写指针。\n' });
  const brokenPlan = path.join(root, 'plan-notail.json');
  fs.writeFileSync(brokenPlan, JSON.stringify({ 示例企业A: { total: 5 } }), 'utf8');
  const res = run(root, brokenPlan);
  check('C2 正本缺 _napTail＝报「巡检没跑」（fail-closed，不许静默绿）', kinds(res, 'C').length >= 1, JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  const { root } = fixture('c-badplan', { '规范/c.md': '# t\n\n正文只写指针。\n' });
  const res = run(root, path.join(root, 'does-not-exist.json'));
  check('A/C 正本读不到＝报黄而不是当通过（fail-closed）', res.json.warns.length >= 2 && kinds(res, 'A').length >= 1 && kinds(res, 'C').length >= 1,
    JSON.stringify(res.json.warns.map((w) => w.kind)));
  const strict = run(root, path.join(root, 'does-not-exist.json'), ['--strict']);
  check('fail-closed 在 --strict 下退 1', strict.status === 1, `status=${strict.status}`);
  fs.rmSync(root, { recursive: true, force: true });
}

// ---------- 升红开关 ----------
{
  const { root, planFile } = fixture('strict', { '规范/d.md': '# t\n\n- 示例企业A每天 25 篇。\n' });
  const soft = run(root, planFile);
  const strict = run(root, planFile, ['--strict']);
  check('默认只报黄退 0、--strict 同输入退 1（能红的开关）', soft.status === 0 && strict.status === 1 && kinds(soft, 'A').length >= 1,
    `soft=${soft.status} strict=${strict.status}`);
  fs.rmSync(root, { recursive: true, force: true });
}

// ---------- 正本搬家跟随（1023 那次 C 段就是因为没跟上正本才自报黄） ----------
{
  const { root, planFile } = fixture('moved', { '规范/e.md': '# t\n\n指针一句就够。\n' });
  const res = run(root, planFile);
  check('C 段读 media-plan._napTail（不再 grep md2batch 常量），正本在位时不自报', kinds(res, 'C').length === 0, JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}

// ---------- 1104 补面：应用侧长期记忆也在扫描面内（能红 + 不误报） ----------
// 背景：MEMORY.md 是每次会话全量注入的现行口径，却长期不在 SURFACES／LOOSE_FILES 里，
// 于是「全局 15 篇/日」「平行副本已建」这类写死值四道门禁全绿。删掉 LOOSE_FILES 那行＝本组正例必红。
{
  const { root, planFile } = fixture('appmem-hit', {
    '.workbuddy/memory/MEMORY.md': '# 长期记忆\n\n- 示例企业B每天 25 篇，别照抄。\n',
  });
  const res = run(root, planFile);
  check('D1 应用侧 MEMORY.md 写死旧篇数能报 A（补面真生效）',
    kinds(res, 'A').length >= 1 && /MEMORY\.md/.test(JSON.stringify(res.json.warns)),
    JSON.stringify(res.json && res.json.warns));
  fs.rmSync(root, { recursive: true, force: true });
}
{
  const { root, planFile } = fixture('appmem-clean', {
    '.workbuddy/memory/MEMORY.md': '# 长期记忆\n\n- 官媒篇数按企业分段，正本＝media-plan.json 的 `<企业>.total`，逐家现算。\n',
  });
  const res = run(root, planFile, ['--strict']);
  check('D2 MEMORY.md 只写指针不误报（--strict 也退 0）',
    res.status === 0 && res.json && res.json.warns.length === 0,
    `status=${res.status} warns=${JSON.stringify(res.json && res.json.warns)}`);
  fs.rmSync(root, { recursive: true, force: true });
}
{
  // 负例：同目录但**未登记**的按日期日志不在扫描面（日志按「历史不改写」保留旧数，扫它必是一片假黄）。
  // 与 D1 一起证明「LOOSE_FILES 那一行」是必要条件——把登记删掉，D1 立刻红。
  const { root, planFile } = fixture('appmem-unregistered', {
    '.workbuddy/memory/2026-11-04.md': '# 当日日志\n\n- 当时示例企业B每天 25 篇（历史取证）。\n',
  });
  const res = run(root, planFile, ['--strict']);
  check('D3 未登记的当日日志不进扫描面（登记行＝必要条件）',
    res.status === 0 && res.json && res.json.warns.length === 0,
    `status=${res.status} warns=${JSON.stringify(res.json && res.json.warns)}`);
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
