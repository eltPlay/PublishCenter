// check_stale_claims.js —— 「新旧口径并存」巡检（1023 用户定：先报黄；误报面清零后 selfcheck「1ah」带 --strict 升红）
//
// 为什么要有：本仓的门禁验的是「指针可达」（check_doc_refs）与「结构齐备」（check_book_toc／
// check_rule_integrity），**从不验「指针指到的正文是不是现行口径」**。1023 一次清点出 52 处候选冲突
// （示例企业B 25 篇 vs 15、光明社会停发 vs 必发、backup 旧 E: 路径、社交分母 /10 vs /8、989 个、371 KB…），
// 四道现有门禁当场全绿——这就是盲区。本脚本补三类可机器判定的形状：
//   A 篇数单源：media-plan.json 的 total 是正本，profile／规范册／06:00 正文里出现的
//     「每天 N 篇／每日 N 篇／genuntil N」与正本不等 ⇒ 黄（同一条 1023 就是靠这个形状被抓出来的）。
//   B 绝对路径存在性：文档里写死的 `X:\...` 路径（联接命令、远端落点、恢复步骤）若已不存在 ⇒ 黄。
//     危害＝照抄即失败，且 `selfcheck.js` 自己就犯过一次（重建联接的命令指向 10-20 改名前的旧根）。
//   C 尾段第二份：企业固定尾段（NAP／公司简介）的逐字正本＝media-plan.json 的 `_napTail`
//     （1023 由 md2batch.ENTERPRISE_NAP_TAIL 迁入，Python／Node 共读同一份），
//     任何 .md 里再出现同一段 60 字以上原文 ⇒ 黄（抄第二份＝必漂，1023 上午那条就是这么来的）。
//   D 现行口径（1202 补）：`现行/当前 + 每天 N 篇` 必须等于 media-plan.total；客户接入清单
//     `N 家内容客户/N 家分工` 必须等于 customers/*.json 实数；客户配置 notes 里的日更数字
//     必须与 media-plan 对齐，且 GEO 官网 10 篇一旦出现必须带「暂停/停发」标记。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\check_stale_claims.js [--strict] [--json]
//                                                 [--ws-root <夹具工作空间>] [--plan <夹具 media-plan.json>]
//   默认**只报黄、退 0**（1023 用户定「先黄再红」）；`--strict` 时有任何黄项即退 1（升红开关）。
//   `--ws-root/--plan` 只供夹具（test_stale_claims.js）使用：断言要能红，输入位就得能换。
const fs = require('fs');
const path = require('path');

const argOf = (name) => {
  const i = process.argv.indexOf(name);
  return i > -1 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : null;
};
const ROOT = argOf('--ws-root') || path.resolve(__dirname, '..', '..');   // publish-pipeline/scripts → 工作空间根
const STRICT = process.argv.includes('--strict');
const AS_JSON = process.argv.includes('--json');
const PLAN = argOf('--plan') || path.join(ROOT, '.workbuddy', 'skills', 'geo-article-publish', 'references', 'media-plan.json');

// 扫描面：规则与口径的落点。新增文档面时往这里加一行（漏面＝那条永远查不到，同 0924 的教训）。
// 1104 补：应用侧长期记忆 `.workbuddy/memory/MEMORY.md` 也是口径落点——它每次会话全量注入，
// 里面写死「全局 15 篇/日」「副本已建」这类句子时，四道旧门禁 + 本脚本原先全绿（实测），
// 于是一直到人工核对才发现已漂。加入 LOOSE_FILES 后由 A/B/C 三类判据一视同仁地盯住。
const SURFACES = [
  '.workbuddy/skills/geo-article-publish/references',
  '.workbuddy/skills/geo-article-generator/references',
  '规范',
  'publish-pipeline/cron',
  '产物库/文档/Agent记忆库',
];
const LOOSE_FILES = [
  'AGENTS.md',
  '.workbuddy/zcode-backup/automations/app-automation-9796c9b8.prompt.txt',
  '.workbuddy/memory/MEMORY.md',   // 1104 补面：应用侧长期记忆＝每次会话注入的现行口径
];

const warns = [];
const exempt = new Map();          // 免责也要看得见：静默豁免＝下一个会话照着死路径抄
function warn(kind, where, detail) { warns.push({ kind, where, detail }); }
function noteExempt(reason, key) {
  const cur = exempt.get(reason) || [];
  if (!cur.includes(key)) cur.push(key);
  exempt.set(reason, cur);
}

function walk(dir, out) {
  let st;
  try { st = fs.statSync(dir); } catch (_) { return out; }
  if (st.isFile()) { out.push(dir); return out; }
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const s = fs.statSync(p);
    if (s.isDirectory()) { if (!/^(_|node_modules|\.git$)/.test(name)) walk(p, out); }
    else if (/\.(md|txt)$/i.test(name)) out.push(p);
  }
  return out;
}

function corpus() {
  const files = [];
  for (const s of SURFACES) walk(path.join(ROOT, s), files);
  for (const f of LOOSE_FILES) { const p = path.join(ROOT, f); if (fs.existsSync(p)) files.push(p); }
  return files;
}

function readPlan() {
  try { return JSON.parse(fs.readFileSync(PLAN, 'utf8')); } catch (e) { return null; }
}

// ---------- A 篇数单源 ----------
// 判据形状：`每天/每日 N 篇` 或 `genuntil N`，且**这个 N 的主语是某企业**时才与正本比。
// 邻近归属（1023 分流时定）：老版用「这行里出现过任何企业名」当主语，把「知乎为同日恢复示例企业A每日 2 篇时接入」
// 这类补语当成示例企业A的总量声明、把「B站该号每日 1 篇」报给同行里最远的企业＝大量误伤。现按「数字前面最近的企业名、
// 没有则数字后 12 字内的首个企业名」归属；中间夹了具体平台名的＝**平台级篇数**（知乎 2 篇／头条 2 篇），
// 与 media-plan.total（＝当日 GEO 官媒总篇数）不是一个量，不比对。
const ALIAS_DROP = /网络|香港歌手|建设$/;
const PLATFORM_RX = /今日头条|头条|搜狐号|搜狐|CSDN|知乎|网易号|网易|百家号|一点号|小红书|B站|哔哩|微博|快手|抖音|视频号|顺企网|公众号/i;
// 就地标注过的历史句不算（本仓约定＝旧事实留档但必须标动作词，见 AGENTS.md「修正旧记忆时」条）
const A_MARK = /作废|已废|退役|历史|当时|原句|旧口径|旧名|旧节名|别名|不再|已改|降到|取证|兜底|示例|夹具/;
// 取证区＝册内一次性声明「下面这些数字是当时的、不当现行值用」的段落（1023 分流时定）：
// 示例企业B册 0920 起就在「官媒篇数任务」节首写了这句，而节内 6~7 条都是排期/产能取证——逐行再标一遍＝把取证句改花。
// 判据：从声明行起、到下一个标题行止，整段豁免（段级声明比行级标记更接近人怎么读这份册子）。
const EVIDENCE_DECL = /不当现行值用|当时口径|取证保留/;
const HEADING = /^#{1,6}\s/;
function attribute(line, numIdx, names) {
  let best = null;
  for (const e of names) {
    const forms = [e, e.replace(ALIAS_DROP, '')];
    for (const form of forms) {
      if (form.length < 2) continue;
      const before = line.lastIndexOf(form, numIdx - 1);
      if (before >= 0 && numIdx - before <= 40 && (!best || before > best.pos)) best = { name: e, pos: before + form.length };
    }
  }
  if (best) return best;
  const tailStart = numIdx;
  for (const e of names) {
    const forms = [e, e.replace(ALIAS_DROP, '')];
    for (const form of forms) {
      if (form.length < 2) continue;
      const after = line.indexOf(form, tailStart);
      if (after >= 0 && after - tailStart <= 12) return { name: e, pos: after };
    }
  }
  return null;
}
function inPathCodeSpan(line, idx) {
  // 反引号码段里带路径分隔符／扩展名的＝文件名引用（如 `示例企业B-官媒每日25篇3个月产能方案-20260911.md`），
  // 文件名里的数字不是口径声明，改它反而毁掉历史产物名。
  let pos = -1;
  const spans = [];
  const rx = /`[^`\n]*`/g;
  let m;
  while ((m = rx.exec(line))) spans.push([m.index, m.index + m[0].length, m[0]]);
  for (const [s, e, txt] of spans) if (idx >= s && idx < e) return /[\\/]|\.md\b|\.py\b|\.js\b|\.json\b/.test(txt);
  void pos;
  return false;
}
function checkCounts(files, plan) {
  if (!plan) { warn('A', PLAN, 'media-plan.json 读不到＝篇数单源巡检没跑（不是"没问题"）'); return; }
  const truths = {};
  for (const [ent, v] of Object.entries(plan)) {
    if (ent.startsWith('_') || !v || typeof v.total !== 'number') continue;
    truths[ent] = v.total;
  }
  const names = Object.keys(truths);
  const RX = /(每天|每日)\s*(\d+)\s*篇|genuntil\s+(\d+)/g;
  for (const f of files) {
    const txt = fs.readFileSync(f, 'utf8');
    const rel = path.relative(ROOT, f);
    let evidence = false;                                // 取证区状态（逐文件重置）
    txt.split(/\r?\n/).forEach((line, i) => {
      // 取证区开关：声明行→ON，下一个标题行→OFF（顺序：先按上一行状态判，声明行本身也豁免）
      if (HEADING.test(line)) evidence = false;
      if (EVIDENCE_DECL.test(line)) { evidence = true; return; }
      if (evidence) return;
      // AGENTS.md 的「旧节名 → 新位置」别名表行＝旧名**逐字**登记（改了就断链），它天生带旧数，不算并存
      if (/(^|\/)AGENTS\.md$/.test(rel.replace(/\\/g, '/')) && /^\s*\|?\s*「/.test(line)) return;
      if (A_MARK.test(line)) return;
      let m;
      RX.lastIndex = 0;
      while ((m = RX.exec(line))) {
        const n = parseInt(m[2] || m[3], 10);
        if (inPathCodeSpan(line, m.index)) continue;
        const who = attribute(line, m.index, names);
        if (!who) continue;
        // 平台级篇数≠计划总量：从「企业主语与数字之间、或数字前 30 字」这一段里出现具体平台名，就判为
        // 「某平台每天几篇」的口径句（1023 分流实测两类误伤：「知乎为同日恢复示例企业A每日 2 篇时接入」＝平台名在主语之前；
        // 「示例企业B头条账号…⇒ 每天 2 篇是上限口径」＝平台名夹在主语与数字之间）。media-plan.total 管的是当日总量，不是单平台。
        const window = line.slice(Math.max(0, Math.min(who.pos, m.index - 30)), m.index);
        if (PLATFORM_RX.test(window)) continue;
        if (n !== truths[who.name]) warn('A', rel + ':' + (i + 1), `${who.name} 写「${n} 篇」，正本 media-plan.total=${truths[who.name]}`);
      }
    });
  }
}

// ---------- D 现行口径 / 客户清单 ----------
const CN_NUM = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function parseCnNumber(s) {
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  let n = 0;
  for (const ch of String(s)) {
    if (CN_NUM[ch] !== undefined) n += CN_NUM[ch];
    else return null;
  }
  return n;
}
function customerFiles() {
  try { return fs.readdirSync(path.join(ROOT, 'publish-pipeline', 'customers')).filter((f) => /\.json$/i.test(f) && !/^_/.test(f)); }
  catch (_) { return []; }
}
function checkCurrentClaims(files, plan) {
  if (!plan) return;
  const truths = {};
  for (const [ent, v] of Object.entries(plan)) {
    if (ent.startsWith('_') || !v || typeof v.total !== 'number') continue;
    truths[ent] = v.total;
  }
  const names = Object.keys(truths);
  const RX = /(?:现行|当前)[^。\n]{0,30}?(?:每天|每日)\s*(\d+)\s*(?:篇|条)/g;
  const SKIP = /作废|已废|当时|原句|旧口径|取证|历史档/;
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    const txt = fs.readFileSync(f, 'utf8');
    txt.split(/\r?\n/).forEach((line, i) => {
      if (EVIDENCE_DECL.test(line) || SKIP.test(line)) return;
      RX.lastIndex = 0;
      let m;
      while ((m = RX.exec(line))) {
        const n = parseInt(m[1], 10);
        const who = attribute(line, m.index, names);
        if (!who) continue;
        const window = line.slice(Math.max(0, Math.min(who.pos, m.index - 30)), m.index);
        if (PLATFORM_RX.test(window)) continue;
        if (n !== truths[who.name]) warn('A', rel + ':' + (i + 1), `现行句写「${n} 篇/条」，正本 media-plan.total=${truths[who.name]}`);
      }
    });
  }
}
function checkCustomerCounts(files) {
  const truth = customerFiles().length;
  const RX = /([一二三四五六七八九十两\d]+)\s*家(?:内容客户|分工)/g;
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    const txt = fs.readFileSync(f, 'utf8');
    txt.split(/\r?\n/).forEach((line, i) => {
      if (A_MARK.test(line) || EVIDENCE_DECL.test(line)) return;
      RX.lastIndex = 0;
      let m;
      while ((m = RX.exec(line))) {
        const n = parseCnNumber(m[1]);
        if (n === null) continue;
        if (truth <= 0) warn('D', rel + ':' + (i + 1), '客户清单读不到＝客户数巡检没跑');
        else if (n !== truth) warn('D', rel + ':' + (i + 1), `写「${m[1]}家」，customers/*.json 实数=${truth}`);
      }
    });
  }
}
function checkCustomerConfigFacts(plan) {
  const dir = path.join(ROOT, 'publish-pipeline', 'customers');
  let files;
  try { files = fs.readdirSync(dir).filter((f) => /\.json$/i.test(f) && !/^_/.test(f)); }
  catch (_) { return; }
  const totals = {};
  for (const [ent, v] of Object.entries(plan || {})) {
    if (ent.startsWith('_') || !v || typeof v.total !== 'number') continue;
    totals[ent] = v.total;
  }
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { continue; }
    const ent = String(j.enterprise || '');
    const notes = String(j.notes || '');
    const rel = 'publish-pipeline/customers/' + f;
    if (totals[ent] !== undefined) {
      const RX = /(?:每天|每日)\s*(\d+)\s*篇/g;
      let m;
      while ((m = RX.exec(notes))) {
        const n = parseInt(m[1], 10);
        if (n !== totals[ent]) warn('A', rel, `${ent} 配置写「每天 ${n} 篇」，正本 media-plan.total=${totals[ent]}`);
      }
    }
    // 示例企业A GEO 官网自 1119 起停发；客户配置里保留「10 篇」时必须同句带暂停标记。
    if (ent === '示例企业A' && /GEO\s*官网\s*10/.test(notes) && !/暂停|停发|已停|作废/.test(notes)) {
      warn('D', rel, '示例企业A配置仍写「GEO 官网 10 篇」但未标暂停（1119 起停发；同句补「暂停」或删除旧句）');
    }
  }
}

// ---------- B 绝对路径存在性 ----------
// 只盯「照抄就会失败」的那一类：可执行步骤里的落点。历史取证句（带 作废/旧/已卸载/改名/快照/取证 等标记）
// 不算——本仓的约定是旧事实就地标注留档，那些行是**故意**留着的路径。
const HISTORY_MARK = /作废|已废|退役|历史|旧根|旧名|旧位置|旧路径|原名|当时|当日|已删|已卸载|卸载|改名|迁移前|快照|取证|回滚依据|联接已|不再|不存在|不在位|已停|停用|停在|孤本|兜底|按需|示例|夹具|占位/;
function cutPath(raw) {
  // 截到第一个不属于路径的字符：中文标点、Markdown 强调、引号、反斜杠结尾等
  let p = raw;
  const stop = /[；，、（）「」【】＝＊`"'|｜<>…~*]/.exec(p);
  if (stop) p = p.slice(0, stop.index);
  return p.replace(/[.\s\\]+$/, '').replace(/\\\\/g, '\\');   // 文档里转义写的 `D:\\x` 归一回 `D:\x`
}
// 带空格的目录名必须连上：`C:\Program Files\Google\Chrome` 截到 `C:\Program` 会**必然**报不存在（1023 实测 2 处误报）。
// ⚠ 两个坑（1023 分流时踩过，都留在这里当护栏）：
//   ① 盘符后**必须有反斜杠**——写成可选就会把 `https://www.toutiao.com/…` 切成 `s://www.toutiao.com/…` 当路径报；
//   ② 空格续接要**取「最长且真实存在的前缀」**，无条件贪心会把路径后面紧跟的英文词（`…PublishCenter project is about`）
//      粘进路径，制造一批永不存在的新假路径。
const SPACED_TAIL = / [A-Za-z0-9_.\-]+/g;
function resolveSpaced(line, matchEnd, base) {
  const toks = [];
  SPACED_TAIL.lastIndex = 0;
  let m;
  while (toks.length < 4 && (m = SPACED_TAIL.exec(line.slice(matchEnd))) && m.index === SPACED_TAIL.lastIndex - m[0].length) toks.push(m[0]);
  for (let k = toks.length; k > 0; k--) {
    const cand = base + toks.slice(0, k).join('');
    let ok;
    try { ok = fs.existsSync(cand); } catch (_) { ok = true; }
    if (ok) return cand;            // 拼到哪一级算哪一级，存在即不是死路径
  }
  return base;                      // 一段都拼不出存在的 ⇒ 按 base 断言
}
// 结构性免责：这些落点**本来就不该在本机存在**，断言它们＝天天误报，误报一多真信号就被埋掉。
// 每条写明理由，且命中数会打印出来——静默豁免与漏扫同级（少一个扫描面＝静默失效）。
const NON_ASSERT = [
  [/^d:\\wbops(\\|$)/i, '客户机本地队列根（公司机上不存在属正常；wb_poll_inbox／wb_up／sync_deploy_share 的默认值就是它）'],
  [/^e:\\/i, '可移动介质（U 盘在位性每天变；`usb` 远端与交接位就住这里，不在位≠口径错）'],
  [/\\临时文件\\/i, '临时文件\\ 是声明可回收位（每日瘦身清），存在性断言无意义'],
  [/^d:\\publishhub-dev/i, 'clone_workspace.py 按需生成的平行副本，非常驻'],
  [/\\_(?:rules|rules-backup|geo-hotfix|geo-hotfix-backup)(\\|$)/i, '客户机通道回执/回滚位（_rules、_rules-backup、_geo-hotfix 只长在客户机上，公司机没有是正常态；11-02 规则快车道）'],
  [/^c:\\windows\\system32\\config\\systemprofile/i, 'SYSTEM 账户位（本门禁以 Administrator 跑，读不到属正常）'],
  // 1109: the RustDesk/pwsh7 rollout docs describe paths that live on the
  // EXTERNAL machines, not on this one. Asserting them here would be a
  // permanent false red -- the same class as the wbops root above.
  [/^c:\\pwsh7(\\|$)/i, '外部机上的无空格 launcher 位（RustDesk/pwsh7 铺开用，公司机上不存在属正常）'],
  [/^c:\\program files\\powershell\\7(\\|$)/i, '外部机的 pwsh7 安装位（本机是 C:\\Program Files\\PowerShell\\7 之外的另一份，外部机才有这个规范安装位；见 rds-pwsh7.ps1）'],
  [/^c:\\windows\\temp\\rds-/i, '外部机上的 RustDesk 铺开暂存位（目标机 C:\\Windows\\Temp，公司机不是它的宿主）'],
  // 1209：Hub Worker 装在**示例企业D机**（外部机），公司机只生成包；断言它存在＝天天误报。
  [/^c:\\programdata\\publishcenter\\worker(\\|$)/i, '示例企业D机上的 Hub Worker 运行时位（S2 安装位，公司机按设计没有；只读安装手册里的目标机路径）'],
  // 1130: OpenChamber 册讲的是「relay 地址优先级」的枚举（企业策略 policy.json ＞ 环境变量 ＞
  // settings.json ＞ 官方默认），policy.json 是**外部机由 MDM/策略下发的位点**，公司机按设计就没有；
  // 断言它存在＝天天误报，与上面 pwsh7/wbops 同类。真查 relay 是否生效看 8788 的 established。
  [/^c:\\programdata\\openchamber(\\|$)/i, '外部机由企业策略下发的位点（OpenChamber 册只把它列为地址优先级的第一顺位，公司机没有 policy.json 是正常态）'],
  // 1111 改名后收尾：以下落点按「客户机最小集」设计本来就不在本机，断言它们＝天天误报。
  // 每条写明理由、命中数照常打印；**不放宽任何断言**，也不把真实资产缺失藏起来。
  [/^d:\\ops-share(\\|$)/i, '公司机共享位 D:\\path\\to\\ops-share\\deploy（8443 下发根 / rules / updates / ops 日志），客户机按设计不挂载'],
  [/^d:\\publishcenter-code(\\|$)/i, '公司机开发仓（sync-from-main.ps1 / push-via-api.ps1 正本），客户机不带'],
  [/^c:\\users\\administrator\\.ssh/i, '公司机部署密钥位 publishcenter_deploy，客户机不带'],
  [/^d:\\openchamber\\config/i, 'OpenChamber 配置实位 D:\\OpenChamber\\App；文档这句是安装形态说明，不是现行落点'],
  [/^c:\\users\\eltplay/i, '公司机／历史用户 profile（.qoder-cn plans），本机不存在属正常'],
  [/^c:\\users\\administrator\\desktop\\示例企业D/i, '桌面素材（AGENTS.md 明写桌面那份不进整体包，取不到）'],
  [/^c:\\users\\administrator\\.qoder(\\|$)/i, 'Qoder 已卸载／退役，历史路径作取证'],
  [/^d:\\opencode(\\|$)/i, 'OpenCode 已卸载／退役，历史路径作取证'],
  [/^d:\\agent工作软件迁移(\\|$)/i, '迁移介质／一次性工作目录，不在位≠口径错'],
  [/^[a-z]:\\publishcenter\\.agents\\skills/i, '历史 skill 联接位（现役在 .workbuddy\\skills），正文记的是迁移前形态'],
];
function checkPaths(files) {
  const RX = /[A-Za-z]:\\{1,2}[^\s`"'）)、，;：]+/g;
  const seen = new Map();
  for (const f of files) {
    const all = fs.readFileSync(f, 'utf8');
    const lines = all.split(/\r?\n/);
    const rel = path.relative(ROOT, f);
    // 文件级免责：这份文件自己就写明了「旧根已改名 / OpenCode 已卸载 / ZCode 已卸载」，那它正文里的旧路径是
    // **事实陈述**，不是可照抄的落点——再报就是噪音（1023 分流时 OpenCode 一族 11 处全属这一类）。
    const declares = {
      oldRoot: /WorkbuddyWorkSpace[^。\n]{0,24}(改名|旧名|历史)|改名[^。\n]{0,24}PublishCenter|旧根/.test(all),
      opencode: /(卸载|已卸)[^。\n]{0,16}OpenCode|OpenCode[^。\n]{0,16}(卸载|已卸|退役)|已停用[^。\n]{0,12}OpenCode/i.test(all),
      zcode: /ZCode[^。\n]{0,24}(卸载|已卸|作废|退役)|已卸载[^。\n]{0,10}ZCode/i.test(all),
      // 1123：`/tmp` 在 Windows 上被 node 解析成 `C:\tmp`，文档写这句是在**讲解析陷阱**，那个位点从来不该存在；
      // 只有正文自己把陷阱讲出来的文件才免责——别的文档真把产物写到 C:\tmp 照样报（负例见 test-stale-claims.js B5b）。
      tmpTrap: /\/tmp[^。\n]{0,24}解析成|解析成[^。\n]{0,24}C:\\tmp/i.test(all),
      // 1111：Agent记忆库里的 project-/reference-/skill- 快照录的是 0907~0926 当时的根路径，
      // 改名后 D:\\path\\to\\workspace 已不存在；这是历史事实陈述，不是可照抄的现行落点。
      historicalSnapshot: /^(?:产物库\\文档\\Agent记忆库)/.test(rel) && /^(?:project|reference|skill)-/i.test(path.basename(f)),
    };
    const skipKey = (p) => {
      if (declares.oldRoot && /^[a-z]:\\workbuddyworkspace/i.test(p)) return '文件级免责：本文件已声明旧根改名';
      if (declares.historicalSnapshot && /^[a-z]:\\workbuddyworkspace/i.test(p)) return '文件级免责：Agent记忆库历史快照（记录当时根路径，非现行落点）';
      if (declares.opencode && /^d:\\opencode(\\|$)/i.test(p)) return '文件级免责：本文件已声明 OpenCode 卸载';
      if (declares.zcode && (/^d:\\zcode(\\|$)/i.test(p) || /\\\.zcode(\\|$)/i.test(p))) return '文件级免责：本文件已声明 ZCode 卸载';
      if (declares.tmpTrap && /^c:\\tmp(\\|$)/i.test(p)) return '文件级免责：本文件已声明 /tmp→C:\\tmp 解析陷阱（描述性反例，不是落点）';
      for (const [rx, why] of NON_ASSERT) if (rx.test(p)) return '结构性免责：' + why;
      return null;
    };
    lines.forEach((line, i) => {
      if (HISTORY_MARK.test(line)) return;
      let m;
      RX.lastIndex = 0;
      while ((m = RX.exec(line))) {
        const base = cutPath(m[0]);
        const p = resolveSpaced(line, m.index + m[0].length, base).replace(/[.\s\\]+$/, '');
        if (p.length < 6) continue;
        if (/<[^>]+>|%|YYYY|MMDD|\$|\{|nope|dummy|fixture|示例/i.test(p)) continue;   // 模板/占位/变量/夹具假路径不算
        if (/^C:\\Users\\([^\\]+)$/i.test(p)) continue;                        // 只到用户目录本身
        if (/^C:\\Users/i.test(p) && !/Administrator|<用户>|eltplay/.test(p)) continue;
        const key = p.toLowerCase();
        const why = skipKey(key);
        if (why) { noteExempt(why, key); continue; }
        if (!seen.has(key)) seen.set(key, []);
        seen.get(key).push(rel + ':' + (i + 1));
      }
    });
  }
  for (const [key, hits] of seen) {
    let exists;
    try { exists = fs.existsSync(key); } catch (_) { exists = true; }        // 判不动就当存在，不制造假黄
    if (!exists) warn('B', hits.slice(0, 3).join(' , '), '路径不存在：' + key + (hits.length > 3 ? ` （共 ${hits.length} 处）` : ''));
  }
}

// ---------- C 尾段是否被抄成第二份 ----------
// 正本＝media-plan.json 的 `_napTail.<企业>.html/social_html`（1023 由 md2batch.ENTERPRISE_NAP_TAIL 迁入，
// Python 侧 md2batch.load_nap_tail() 读这一份；Node 侧那份 1105 随已删除的 backend_backfill.js 一起退役）。
// 扫描面只含 .md/.txt，正本自己（.json）不在面上 ⇒ 不会自撞。
function stripTags(s) { return String(s).replace(/<[^>]+>/g, ''); }
function checkTailCopies(files, plan) {
  if (!plan) { warn('C', PLAN, 'media-plan.json 读不到＝尾段第二份巡检没跑（不是"没问题"）'); return; }
  const tail = plan._napTail;
  if (!tail || typeof tail !== 'object') { warn('C', PLAN, '_napTail 正本缺失＝尾段第二份巡检没跑（md2batch 与回填门都会静默放行，先补正本）'); return; }
  const frags = [];
  for (const [ent, spec] of Object.entries(tail)) {
    if (ent.startsWith('_') || !spec || typeof spec !== 'object') continue;
    for (const k of ['html', 'social_html']) {
      const v = spec[k];
      if (typeof v !== 'string') continue;
      const flat = stripTags(v).replace(/\s+/g, '');
      if (flat.length < 60) continue;
      frags.push({ ent, probe: flat.slice(0, 60) });
    }
  }
  if (!frags.length) { warn('C', PLAN, '_napTail 里取不到 60 字以上的 html/social_html＝本项巡检没跑'); return; }
  for (const f of files) {
    const txt = fs.readFileSync(f, 'utf8').replace(/\s+/g, '');
    for (const fr of frags) {
      if (txt.includes(fr.probe)) warn('C', path.relative(ROOT, f), `逐字抄了「${fr.ent}」尾段（正本＝media-plan._napTail，改成指针）：${fr.probe.slice(0, 28)}…`);
    }
  }
}

function main() {
  const files = corpus();
  const plan = readPlan();
  checkCounts(files, plan);
  checkCurrentClaims(files, plan);
  checkCustomerCounts(files);
  checkCustomerConfigFacts(plan);
  checkPaths(files);
  checkTailCopies(files, plan);
  const dedup = [];
  const seen = new Set();
  for (const w of warns) { const k = w.kind + '|' + w.where + '|' + w.detail; if (!seen.has(k)) { seen.add(k); dedup.push(w); } }
  if (AS_JSON) {
    console.log(JSON.stringify({ scanned: files.length, warns: dedup, exempt: [...exempt.entries()].map(([why, keys]) => ({ why, count: keys.length, keys })) }, null, 1));
  } else {
    console.log(`扫描 ${files.length} 份规则/口径文档（正本：${path.relative(ROOT, PLAN) || PLAN}）`);
    for (const w of dedup) console.log(`  🟡 [${w.kind}] ${w.where} — ${w.detail}`);
    if (exempt.size) {
      console.log(`\nℹ 已免责的路径位点（打印出来＝看得见，不是没扫）：`);
      for (const [why, keys] of exempt) console.log(`  · ${keys.length} 个 — ${why}：${keys.slice(0, 4).join(' / ')}${keys.length > 4 ? ' …' : ''}`);
    }
    console.log(dedup.length ? `\n⚠ 陈旧口径候选 ${dedup.length} 条（${STRICT ? '判红' : '先黄，不判红'}）` : '\n✅ 未发现新旧口径并存（A 篇数单源／B 路径存在性／C 尾段第二份／D 现行口径与客户清单）');
  }
  process.exit(STRICT && dedup.length ? 1 : 0);
}
main();
