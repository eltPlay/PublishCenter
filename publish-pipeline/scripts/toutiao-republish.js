#!/usr/bin/env node
// toutiao-republish.js —— 头条「发完立刻查访客可见性 → 不可见的反馈并尝试补发一次」（0917 用户定）。
//
// 用户口径（0917 原话）：「每次发今日头条的时候如果遇到访客不可见的情况记得反馈并尝试补发」。
// ⚠⚠ 0917 实测订正（用户追问「你是原封不动的重发一次？」后）：**原样重发 0/3 生效**（同标题同正文同图、只换 id，三篇补发后仍全部 15），
//   且逐字重复可能被消重、每次尝试在账号上多留一篇不可见的稿 ⇒ **补发必须以「改写稿」进行**（换标题+改写正文，按普通头条稿发布）。
// ⚠ 1020 再收一道（10-20 06:53 事故：手工跑漏了 --report-only，同标题补出 `-bf1`，两条都 0 展现——与 09-18 的《内容审核通知》同一判重）：
//   补发改为**双钥匙 + 改写稿**：config.json 的 `toutiaoRepublish === true` **且**命令行显式 `--republish` **且** `--rewrite` 提供改写稿
//   （标题必须换、正文相似度 < 0.95）。任一不满足＝只核验并反馈。原样重发这条路已被代码封死：非补发模式走不到 `-bf` 生成点。
// 为什么是「补发」而不是「编辑重发」：0917 实验一已证明——**在编辑页改内容再重新提交不会重新判定**
//   （`visibilityLevel`/`publishTime` 都不变）。补发＝**把同一篇稿作为新的一篇重新提交**（换 item.id，
//   因为管线的去重键是 `企业:item.id:平台`，沿用旧 id 会被直接跳过），这样才会拿到一次全新的判定。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\toutiao-republish.js <企业> --batch <input/xxx.json> [--max N] [--dry-run] [--pages 3]
//   （通常由 index.js 在头条批次发布完成后**自动调用**，无需手工跑；也可单独跑做体检）
//   真要补发（人工、且已写好改写稿）：
//     ... --republish --rewrite <改写稿.json>
//     改写稿格式：{"<原批次 item.id>": {"title": "新标题", "content": "改写后的正文", "html": "可选：带 <p>/<img> 的正文"}}，缺篇/同题/同文一律拒（退出码 2）。
//     ⚠ 适配器读的是 `item.html || content 派生段落`（platforms/toutiao.v4.js），所以**只给 content 不给 html 时，本脚本会用 content 生成段落覆盖旧 html**——
//       1030 之前这里直接把原 html 带着走，等于「只换标题不换正文」，改写白做（已修，见 newItems 的 rwHtml）。
//
// 退出码：0 = 无需补发或补发后都可见；1 = 补发后仍有不可见的（调用方据此提示人工）；
//         2 = 拿不到必要的输入/数据（例如批次里没有头条篇目、读不到后台列表）。
//
// 留痕：`publish-pipeline\out\toutiao-republish.json`（逐次覆盖，最近一次的结果）+ 控制台逐条打印。

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const ROOT = path.dirname(path.dirname(__dirname));
const NODE = path.join(ROOT, 'runtime', 'node', 'node.exe');
const PP = path.join(ROOT, 'publish-pipeline');
const STATUS = path.join(PP, 'scripts', 'toutiao-article-status.js');
const OPEN = path.join(PP, 'scripts', 'open-platform.js');   // 0929：核验前把 企业×toutiao 实例拉起来
const PROG = path.join(PP, 'progress.json');
const OUT = path.join(PP, 'out', 'toutiao-republish.json');
const { loadConfig } = require('../lib/wsroot');
const { diceSimilarity, sameTitle } = require('../lib/toutiao-title');
const CFG = loadConfig();

const argv = process.argv.slice(2);
const flag = (k) => argv.includes(k);
const argOf = (k, d) => { const i = argv.indexOf(k); return i > 0 ? argv[i + 1] : d; };
const ent = argv.filter((a) => !a.startsWith('--'))[0] || '示例企业A';
const batchArg = argOf('--batch', null);
const maxRepublish = parseInt(argOf('--max', '5'), 10);
const pages = argOf('--pages', '3');
const dryRun = flag('--dry-run');
// 1020：reportOnly 的默认值改从 config.json 读，且补发要过两道钥匙（见文件头）。
// 旧写法默认「会补发」，漏一个 --report-only 就补出同题稿（10-20 06:53 实测）。
function decideRepublishMode(args, cfg) {
  const has = (k) => args.includes(k);
  if (has('--report-only') && has('--republish')) return { error: '--report-only 与 --republish 互斥' };
  const cfgAllows = !!cfg && cfg.toutiaoRepublish === true;
  const explicitRepublish = has('--republish');
  const explicitReport = has('--report-only');
  const reportOnly = explicitReport || !(cfgAllows && explicitRepublish);
  return {
    reportOnly,
    republish: !reportOnly,
    reason: explicitReport ? 'flag:--report-only'
      : !cfgAllows ? 'config:toutiaoRepublish!=true'
        : !explicitRepublish ? 'need-explicit--republish' : 'config+flag',
  };
}

// 改写稿硬门：标题必须换（同题/包含都拒），正文必须是真改写（Dice < 0.95）且不像残稿。
// 判据与写稿侧同源＝lib/toutiao-title.js，别在两处各写一套。
function validateRewrites(items, rewrites) {
  const errors = [];
  const applied = new Map();
  for (const it of items) {
    const rw = rewrites && rewrites[it.id];
    if (!rw) { errors.push(it.id + '：改写稿缺少这一篇（键必须是原批次 item.id）'); continue; }
    const title = String(rw.title || '').trim();
    const content = String(rw.content || rw.body || '').trim();
    let bad = false;
    if (!title) { errors.push(it.id + '：改写稿没给 title'); bad = true; }
    else if (sameTitle(title, it.title)) { errors.push(it.id + '：标题未换（同题或仅增删几个字）——《' + title + '》'); bad = true; }
    if (!content) { errors.push(it.id + '：改写稿没给 content（正文）'); bad = true; }
    else {
      const sim = diceSimilarity(content, it.content || '');
      if (sim >= 0.95) { errors.push(it.id + '：正文与原文高度雷同（相似度 ' + sim.toFixed(3) + ' ≥ 0.95），不算改写'); bad = true; }
      if (content.length < 200) { errors.push(it.id + '：正文过短（' + content.length + ' 字），不像成稿'); bad = true; }
    }
    if (!bad) applied.set(it.id, { title, content, html: String(rw.html || '').trim() });
  }
  return { ok: errors.length === 0, errors, applied };
}

const MODE = decideRepublishMode(argv, CFG);
if (MODE.error) { console.error(MODE.error); process.exit(2); }
const reportOnly = MODE.reportOnly;
// 相对路径先按 publish-pipeline 解析（index.js 传 input/xxx.json），解析不到再按当前目录（从工作空间根手工跑）
function resolveInput(p) {
  if (path.isAbsolute(p)) return p;
  const inPP = path.join(PP, p);
  return fs.existsSync(inPP) ? inPP : path.resolve(p);
}
const rewriteArg = argOf('--rewrite', null);
const log = (m) => console.log('[republish] ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 从后台读「篇 id → 判定」；失败返回 null（调用方据此报"查不到"而不是当成没问题）
// ⚠ 0929 修静默失效（症状实测，**根因未定位**）：`index.js` 每次发完头条都打印「🔎 开始核验访客可见性」，
//   但 0929 三批（10:05:14 / 10:09:09 / 10:14:40 起跑）**三次都在 60 秒后报「读不到头条后台列表」并退 2**，
//   `toutiao-republish.json` 当天一次都没被重写＝那句"开始核验"其实什么都没验。
//   两条候选，①已被实测**部分否证**（别照旧注释下结论）：
//   ①「核验时实例不在」＝**这一类本函数的复探确实救得回来**（0929 10:2x 手测：netstat 上 :9431 无监听 →
//     跑本脚本 → 打印「首探读不到…先 open-platform 再复探一次」→「复探成功：读到 4 篇后台列表」→ 逐篇判定成功）。
//     ⚠ 但**管线内那三次不属于这一类**：`♻ 回收实例 :9431` 的日志时间是 10:06:17，**排在核验失败 10:06:14 之后**
//     ⇒ 失败那会儿实例是活的，所以"回收导致读不到"这个说法对这三次**不成立**。
//   ②「实例活着但列表读不到」＝**那三次属于这一类，仍未定位**。同型症状本轮实跑命中过：
//     `toutiao-article-status.js` 在窗口刚被 open-platform 拉起、状态不稳时抛
//     `page.goto: net::ERR_ABORTED; maybe frame was detached?`（重开一次窗口就正常）；
//     另一条可能是下一篇 CLI 卡在发布锁上排队时抢了页面（日志有「正被 cli pid=45192 占用」）。
//   ⇒ 现在的恢复路径只保证"实例不在"这一类不再空跑；②类仍靠**失败落盘**（error=backend-list-unreadable）暴露给人。
//   改法＝首探读不到先 `open-platform.js` 拉起实例再复探一次；仍读不到就把**失败本身写进报告**（见下方）。
// 1029 C15 根因（现场取证：实例掉线→兜底自拉→打印收尾日志，JSON 后跟 28 字符中文日志）：
// 状态脚本 `--json` 的 stdout 尾部会混入「收尾：关工作页 N 个…」这类日志行；
// 旧写法 `JSON.parse(txt.slice(i))` 把日志一起塞进解析器 ⇒ 抛
// "Additional text encountered after finished reading JSON content" ⇒ 归成 bad-json
// ⇒ 误报 backend-list-unreadable。这里按括号配平截出**完整对象**再解析，
// 前面的日志（如「实例不在…兜底自拉」）也一并跳过。
function extractJsonObject(text) {
  const s = String(text || '');
  let from = 0;
  let tried = 0;
  while (tried < 50) {
    const i = s.indexOf('{', from);
    if (i < 0) return null;
    tried++;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let k = i; k < s.length; k++) {
      const ch = s[k];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(s.slice(i, k + 1)); } catch (_) { break; }   // 这个起点不是 JSON，换下一个 {
        }
      }
    }
    from = i + 1;
  }
  return null;
}

function probeBackend() {
  const r = spawnSync(NODE, [STATUS, ent, '--pages', String(pages), '--json'],
    { cwd: PP, encoding: 'utf8', timeout: 420000, env: Object.assign({}, process.env, { NO_PROXY: '127.0.0.1,localhost' }) });
  const txt = r.stdout || '';
  // 1029 C15：解析失败也把原始 stdout/stderr 带回去，失败报告才可能定位「实例活着但列表读不到」。
  const raw = (txt + (r.stderr || '')).slice(-1500);
  const parsed = extractJsonObject(txt);
  if (parsed === null) {
    // 区分「输出里根本没有 JSON」与「有 JSON 但解析不了」——两者的排障方向不同
    return { _error: txt.includes('{') ? 'bad-json' : 'no-json', _rc: r.status, _raw: raw };
  }
  return parsed;
}

function readBackend() {
  const first = probeBackend();
  if (first && first.articles) return first;
  log('首探读不到后台列表（实例不在、或实例在但列表接口 60 秒读不到——两类都可能），先 open-platform 再复探一次…');
  spawnSync(NODE, [OPEN, ent, 'toutiao'],
    { cwd: PP, encoding: 'utf8', timeout: 180000, env: Object.assign({}, process.env, { NO_PROXY: '127.0.0.1,localhost' }) });
  const waitMs = 6000;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);   // 同步等实例就绪（本脚本全程 spawnSync，不用回调）
  const second = probeBackend();
  if (second && second.articles) { log('复探成功：读到 ' + second.articles.length + ' 篇后台列表'); return second; }
  // 1029 C15：今天两次 backend-list-unreadable 都是「实例活着但刚被拉起、页面 ERR_ABORTED」；
  // 一次复探不够，再强制重启实例并多等 15 秒。
  log('复探仍读不到，强制重启头条实例后再试一次…');
  spawnSync(NODE, [OPEN, ent, 'toutiao', '--force'],
    { cwd: PP, encoding: 'utf8', timeout: 180000, env: Object.assign({}, process.env, { NO_PROXY: '127.0.0.1,localhost' }) });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
  const third = probeBackend();
  if (third && third.articles) log('二次重启后读到 ' + third.articles.length + ' 篇后台列表');
  return third;
}

async function main() {
  if (!batchArg) { console.error('用法：toutiao-republish.js <企业> --batch <input/xxx.json> [--max N] [--dry-run]'); process.exit(2); }
  const batchPath = resolveInput(batchArg);
  if (!fs.existsSync(batchPath)) { console.error('批次文件不存在：' + batchPath); process.exit(2); }

  const items = JSON.parse(fs.readFileSync(batchPath, 'utf8'));
  const tt = items.filter((it) => (it.platforms || []).includes('toutiao'));
  if (!tt.length) { log('本批次没有头条篇目，跳过'); process.exit(0); }

  const prog = fs.existsSync(PROG) ? JSON.parse(fs.readFileSync(PROG, 'utf8')) : {};
  // 进度键：<企业>:<item.id>:toutiao（见 index.js 的 state.key）；url 里带 article id
  const published = [];
  for (const it of tt) {
    const e = Object.entries(prog).find(([k]) => k === ent + ':' + it.id + ':toutiao');
    const rec = e && e[1];
    if (!rec) { log('（未在本批进度里找到，可能没发或未完成）' + it.title.slice(0, 24)); continue; }
    if (rec.status !== 'done') { log('（本批状态 ' + rec.status + '，跳过）' + it.title.slice(0, 24)); continue; }
    const m = /\/(?:article|item)\/(\d+)/.exec(rec.url || '');
    published.push({ item: it, articleId: m ? m[1] : null, url: rec.url });
  }
  if (!published.length) { log('本批没有「已发布成功」的头条篇目，跳过'); process.exit(0); }

  const be = readBackend();
  if (!be || !be.articles) {
    // ⚠ 0929：读不到列表时**也要把这一轮的结果落盘**——旧写法直接 exit 2，报告里留着上一轮的旧数据，
    //   下一轮只读文件就会把"过期结论"当成"今天验过了"（静默失效）。失败也必须有自己的、带当天时间戳的记录。
    const fail = {
      at: new Date().toISOString(), ent, batch: batchArg,
      checked: published.length, unpublic: null, pending: [], republished: [], stillUnpublic: [],
      error: 'backend-list-unreadable',
      statusError: (be && be._error) || 'unknown',
      statusRc: (be && be._rc) !== undefined ? be._rc : null,
      statusRaw: (be && be._raw) || '',
      note: '读不到头条后台列表（首探＋open-platform 复探都失败）＝**本轮没验成**，不据此断言"都可见"；'
          + '需人工跑 toutiao-article-status.js ' + ent + ' 复核',
    };
    try { fs.writeFileSync(OUT, JSON.stringify(fail, null, 1), 'utf8'); } catch (e) {}
    console.error('读不到头条后台列表（实例没起或接口异常）——**不据此断言"都可见"**，请人工确认');
    console.error('   已把失败写进 ' + OUT + '（error=backend-list-unreadable），不留过期报告');
    process.exit(2);
  }
  const byId = new Map(be.articles.map((a) => [String(a.id), a]));

  log('本批头条 ' + published.length + ' 篇，逐篇核验访客可见性：');
  const bad = [];
  // 0924：verdict=pending（visLevel≤1）＝**审核未出**，既不是「不可见」也不能据此决定补发
  //   （实测约 20 分钟后自翻 40；补发只会在账号上多留一篇）。单独归桶、报「稍后复测」。
  const pending = [];
  for (const p of published) {
    const a = p.articleId ? byId.get(String(p.articleId)) : null;
    if (!a) { log('  ⚠ 后台列表里没找到（可能已翻页/已删）：' + p.item.title.slice(0, 26)); continue; }
    if (a.verdict === 'pending') {
      log('  🔶 审核未出（visLevel=' + a.visibilityLevel + '）——不判不可见、不补发，请稍后复跑核验：《' + p.item.title.slice(0, 30) + '》');
      pending.push({ ...p, vis: a.visibilityLevel });
      continue;
    }
    const ok = a.verdict === 'public' && a.showShare !== false;
    log('  ' + (ok ? '✅ 可见' : '❌ **访客不可见**') + '  visLevel=' + a.visibilityLevel + '  《' + p.item.title.slice(0, 30) + '》');
    if (!ok) bad.push({ ...p, vis: a.visibilityLevel, reason: a.forbidShareReason || '' });
  }

  if (!bad.length) {
    log(pending.length
      ? ('没有「限流不公开」的篇目；但 ' + pending.length + ' 篇**审核未出**，终态未定——稍后复跑本脚本再判，别现在动它。')
      : '全部可见，无需补发。');
    fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), ent, batch: path.basename(batchPath), checked: published.length, unpublic: 0, pending: pending.map((b) => ({ title: b.item.title, visLevel: b.vis, articleId: b.articleId })), republished: [], stillUnpublic: [] }, null, 1), 'utf8');
    process.exit(0);
  }

  log('');
  log('⚠ 有 ' + bad.length + ' 篇访客不可见' + (bad[0].reason ? '（平台标注：' + bad[0].reason + '）' : '') + '。');
  log('   ⚠ 提示：**原样重发实测 0/3 生效**（且可能被消重、多留重复稿）——正确动作是**写一篇改写稿**（换标题+改写正文）；补发＝人工显式 `--republish --rewrite <改写稿>`，且 config.json 的 toutiaoRepublish 必须为 true。');
  const todo = bad.slice(0, maxRepublish);
  if (bad.length > todo.length) log('（本次只补发前 ' + todo.length + ' 篇，其余下轮或人工处理）');

  if (dryRun) { log('--dry-run：不实际补发。'); process.exit(1); }
  if (reportOnly) {
    log('只核验与反馈，**本次不补发**（原因：' + MODE.reason + '）。补发＝人工显式 `--republish --rewrite <改写稿>`。');
    fs.writeFileSync(OUT, JSON.stringify({
      at: new Date().toISOString(), ent, batch: path.basename(batchPath), reportOnly: true, reportOnlyReason: MODE.reason,
      checked: published.length, unpublic: bad.length, unpublicTitles: bad.map((b) => b.item.title),
      pending: pending.map((b) => ({ title: b.item.title, visLevel: b.vis, articleId: b.articleId })),
      republished: [], stillUnpublic: bad.map((b) => ({ title: b.item.title, visLevel: b.vis, articleId: b.articleId })),
    }, null, 1), 'utf8');
    log('结果已写 ' + OUT + ' —— **请把这几篇被限的反馈给用户**。');
    process.exit(1);
  }

  // ---- 补发路径：只有 config=true 且显式 --republish 才走得到这里 ----
  // 内部断言：任何非补发模式都不得生成 `-bf` 条目（1020 事故的机器兜底）。
  if (!MODE.republish) throw new Error('内部断言：report-only 模式不得生成 -bf 条目');
  if (!rewriteArg) {
    console.error('拒绝补发：必须提供 --rewrite <改写稿.json>（换标题+改写正文）。同标题重发会直接触发头条「高度相似」判重。');
    process.exit(2);
  }
  const rewritePath = resolveInput(rewriteArg);
  if (!fs.existsSync(rewritePath)) { console.error('改写稿不存在：' + rewritePath); process.exit(2); }
  let rewrites;
  try { rewrites = JSON.parse(fs.readFileSync(rewritePath, 'utf8')); }
  catch (e) { console.error('改写稿不是合法 JSON：' + e.message); process.exit(2); }
  const rwCheck = validateRewrites(todo.map((b) => b.item), rewrites);
  if (!rwCheck.ok) {
    console.error('拒绝补发：改写稿未通过硬门：');
    rwCheck.errors.forEach((e) => console.error('  - ' + e));
    process.exit(2);
  }

  // 新 item.id：加后缀 `-bf1`（并避开历史已用过的），保证不被管线的去重键跳过
  const newItems = todo.map((b) => {
    let n = 1, id = b.item.id + '-bf' + n;
    while (Object.keys(prog).some((k) => k.startsWith(ent + ':' + id + ':'))) id = b.item.id + '-bf' + (++n);
    const rw = rwCheck.applied.get(b.item.id);
    // 正文必须跟着换：适配器读 item.html || content 派生段落，只改 content 会照旧发原文（标题改了、正文没改＝头条判高度相似）
    const rwHtml = rw.html || String(rw.content).split(/\n+/).map((s) => s.trim()).filter(Boolean)
      .map((s) => '<p>' + s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</p>').join('');
    return { ...b.item, id, title: rw.title, content: rw.content, html: rwHtml };
  });
  const outName = path.basename(batchPath).replace(/\.json$/, '') + '-补发-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + Date.now().toString().slice(-4) + '.json';
  const outPath = path.join(PP, 'input', outName);
  fs.writeFileSync(outPath, JSON.stringify(newItems, null, 1), 'utf8');
  log('补发批次已建：' + outPath + '（' + newItems.length + ' 篇）');

  const r = spawnSync(NODE, ['index.js', '--publish', path.relative(PP, outPath), '--enterprise', ent],
    { cwd: PP, encoding: 'utf8', timeout: 1800000, env: { ...process.env, TT_NO_VISIBILITY_CHECK: '1' } });
  const tail = ((r.stdout || '') + (r.stderr || '')).split(/\r?\n/).filter((l) => /成功|失败|blocked|❌|✅/.test(l)).slice(-8).join('\n');
  log('补发运行结束（退出码 ' + r.status + '）：\n' + tail);

  // 等判定落定再复检（实测发布后立刻就有 visLevel，但留一点余量更稳）
  await sleep(60000);
  const prog2 = JSON.parse(fs.readFileSync(PROG, 'utf8'));
  const newIds = newItems.map((it) => {
    const e = Object.entries(prog2).find(([k]) => k === ent + ':' + it.id + ':toutiao');
    const m = e && /\/(?:article|item)\/(\d+)/.exec((e[1] && e[1].url) || '');
    return { item: it, articleId: m ? m[1] : null };
  });
  const be2 = readBackend();
  const byId2 = be2 && be2.articles ? new Map(be2.articles.map((a) => [String(a.id), a])) : new Map();
  log('');
  log('补发复检：');
  const still = [];
  for (const n of newIds) {
    const a = n.articleId ? byId2.get(String(n.articleId)) : null;
    if (!a) { log('  ⚠ 未取到判定（没发成功或还没进列表）：' + n.item.title.slice(0, 26)); still.push({ id: n.item.id, title: n.item.title, note: '未取到判定' }); continue; }
    const ok = a.verdict === 'public' && a.showShare !== false;
    // 0924：补发后仍是 pending ＝ 终态未定（不是"仍不可见"）；但仍计入 still——没确认公开就不能报成功
    log('  ' + (ok ? '✅ 补发后可见' : (a.verdict === 'pending' ? '🔶 补发后仍审核未出（终态未定，稍后复跑核验）' : '❌ 补发后仍不可见')) + '  visLevel=' + a.visibilityLevel + '  《' + n.item.title.slice(0, 28) + '》');
    if (!ok) still.push({ id: n.item.id, title: n.item.title, visLevel: a.visibilityLevel, articleId: n.articleId });
  }
  fs.writeFileSync(OUT, JSON.stringify({
    at: new Date().toISOString(), ent, batch: path.basename(batchPath),
    checked: published.length, unpublic: bad.length,
    unpublicTitles: bad.map((b) => b.item.title),
    rewriteFile: path.basename(rewritePath),
    republished: newItems.map((i) => ({ id: i.id, title: i.title })),
    stillUnpublic: still,
  }, null, 1), 'utf8');
  log('结果已写 ' + OUT);
  if (still.length) log('⚠ **补发后仍有 ' + still.length + ' 篇不可见** —— 按用户口径这属"尝试过仍不行"，如实反馈给用户，别再自行重试（每次重试都会在账号上多留一篇）。');
  process.exit(still.length ? 1 : 0);
}

if (require.main === module) {
  main().catch((e) => { console.error('FATAL ' + e.message); process.exit(2); });
}

module.exports = { decideRepublishMode, validateRewrites, extractJsonObject };
