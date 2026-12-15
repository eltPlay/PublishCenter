'use strict';
// lib/delivery-ledger.js —— 「交付底账」：把散在七处的当日证据聚成一个只读视图（1023 第二轮）。
//
// 为什么要有：查「某客户今天到底发了没、验了没、交了没」原来要同时开 9876 看板、progress.json、
//   daily-run-log.json、GEO manifest、媒体订单目录、客户机回执与产物库文档——七处各自为政，
//   而且 daily-run-log 只有一句自由文本（1023 实测：它写「示例企业D5/媒体5 complete」，
//   同一天的客户机告警却是顺企 0/30、搜狐 2 篇零凭证）。本模块只读不算账、不写任何业务文件。
//
// 四段口径（AGENTS.md「同一事实只允许一处正文」⇒ 这里全是派生视图，不是第二本账）：
//   计划 plan        ＝ input 批次文件 + 客户机告警 CREATE-DONE + GEO manifest target + 官网报告条数 + media-plan total
//   执行 execution   ＝ progress.json（唯一断点）∪ 发布事件流 + 客户机告警 done=x/y + 官网报告 + 媒体订单 phase
//   核验 verification＝ done 是否有对外链接（草稿型/无单篇链平台除外）+ GEO 回填证据 + 媒体 taskId
//   交付 delivery    ＝ 当日产物（每日发布结果 / 链接汇总表 / 媒体发布映射）+ 客户机回执与心跳
//
// ⚠ 1112 起：外部机不再回传发布批次状态，改由外部机上的 OpenChamber 经服务器 relay 中转、
//   作为公司机 OpenChamber 的远程实例被控制。策略正本＝publish-pipeline/cron/flight-watch-no-return.json，
//   判据与实例状态＝lib/remote-instances.js；名单内机器的 CLIENT_* / 心跳 / 回执 / 裸仓 progress 类告警
//   一律不再参与当天判定（那批证据停在 1110 ⇒ 恒真误报），批次状态到远程实例核验。
//   策略读不到＝fail-closed 回退本地判据，绝不静默抑制（回归＝test-remote-instances.js）。
//
// ⚠ 客户机证据走**裸仓**（ops-share\wbops\<m>\*.git）而不是 D:/path/to/ops-share\view 镜像：
//   镜像由 ops_status_board.ps1 以 SYSTEM 拉取，1023 实测它已停在 10-13 却仍报「镜像已对齐」，
//   拿它当数据源会把「查不到」说成「没干活」。裸仓是客户机自己 push 的，才是真凭据。
//
// 测试注入：collect({sources}) 直接喂快照，build 不碰磁盘；只有 loadSources 读盘。

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const alias = require('./enterprise-alias');   // 账号位→主企业：底账只认主企业一行，账号明细进 accounts[]

const feed = require('./publish-feed');
const docscan = require('./docscan');
const skipDays = require('../scripts/skip_days');
const shunqiProgress = require('./shunqi-progress');   // 1102 I5：顺企目标/已发/剩余的唯一算法
const { WS_ROOT } = require('./wsroot');
const remoteInstances = require('./remote-instances');   // 1112：外部机＝OpenChamber 远程实例，回传证据不再是状态判据

const SCHEMA = 1;
const DEFAULT_OPS_ROOT = 'D:\\path\\to\\ops-share\\wbops';
const DAY_MS = 86400000;
const GIT_TTL_MS = 30000;
const MAX_DOC_BYTES = 512 * 1024;
// 这些平台的「成功」本来就没有单篇对外链接，缺 URL 不算核验缺口。
const NO_PUBLIC_URL = new Set(['kuaishou']);
// 断点/事件流里代表「这一篇没成」的状态；skipped-* 与 dryrun-ok 是幂等跳过与填表演练，不算失败。
const FAIL_STATUS = new Set(['retry', 'failed', 'blocked', 'needs-login']);
const DONE_STATUS = new Set(['done']);

function pad(n) { return n < 10 ? '0' + n : String(n); }
// 中文占两列：不量宽度就没法对齐表格（名字列一漂整行都对不上）。
function dispWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  return w;
}
function padDisp(s, n) { const d = n - dispWidth(s); return d > 0 ? s + ' '.repeat(d) : s; }
function localStamp(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}
function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
// 文件修改时刻 → 本地日期。用来兜住「批次文件名里的日期 token 写错」这种静默失败：
// 1018 实测 example_a-281028-*.json（本意 261028）会被 inferDateFromName 解析成 **2028-10-28**，
// 于是整批 17 篇计划凭空消失、页面只剩「平台发布 —」。文件名仍是第一判据，只在
// 「文件名日期比查看日超前 60 天以上、且文件本身是今天落的」时才按文件日期纠偏并报数据源问题。
function dateOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dayBounds(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!m) throw new Error(`日期格式应为 YYYY-MM-DD，收到 ${JSON.stringify(date)}`);
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const start = new Date(y, mo - 1, d, 0, 0, 0, 0);
  if (start.getFullYear() !== y || start.getMonth() !== mo - 1 || start.getDate() !== d) {
    throw new Error(`不是真实日期：${date}`);
  }
  return { date, compact: `${y}${pad(mo)}${pad(d)}`, start: start.getTime(), end: start.getTime() + DAY_MS };
}

// 文件名里的日期：取**最靠左**的那个日期串（8 位、6 位或 YYYY-MM-DD），年一律补 20。
// 为什么取最左：`example_a-261022-rest-补发-20261021-7525.json` 的主日期是 261022，
// 后面那个 20261021 是「补的是哪一天的稿」，按最长/最后取会把补发批次记到错误的日子。
function inferDateFromName(name) {
  const s = String(name || '');
  for (let i = 0; i < s.length; i++) {
    const dashed = /^(\d{4})-(\d{2})-(\d{2})/.exec(s.slice(i));
    if (dashed && isValid(dashed[1], dashed[2], dashed[3])) return `${dashed[1]}-${dashed[2]}-${dashed[3]}`;
    const eight = s.slice(i, i + 8);
    if (/^\d{8}$/.test(eight) && isValid(eight.slice(0, 4), eight.slice(4, 6), eight.slice(6, 8))) {
      return `${eight.slice(0, 4)}-${eight.slice(4, 6)}-${eight.slice(6, 8)}`;
    }
    const six = s.slice(i, i + 6);
    const leftOk = i === 0 || !/\d/.test(s[i - 1]);
    const rightOk = i + 6 >= s.length || !/\d/.test(s[i + 6]);
    if (/^\d{6}$/.test(six) && leftOk && rightOk && isValid('20' + six.slice(0, 2), six.slice(2, 4), six.slice(4, 6))) {
      return `20${six.slice(0, 2)}-${six.slice(2, 4)}-${six.slice(4, 6)}`;
    }
  }
  return null;
}

function isValid(y, mo, d) {
  const Y = Number(y), M = Number(mo), D = Number(d);
  if (Y < 2020 || Y > 2100 || M < 1 || M > 12 || D < 1 || D > 31) return false;
  const dt = new Date(Y, M - 1, D);
  return dt.getFullYear() === Y && dt.getMonth() === M - 1 && dt.getDate() === D;
}

// 公众号后台编辑页 URL 带 token=SECRET，底账是要给人看/给人截图的 ⇒ 查询串一律剥掉。
function sanitizeUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  const base = url.split('?')[0];
  if (/mp\.weixin\.qq\.com\/cgi-bin\/appmsg/.test(base)) return null;
  return base;
}

function parseProgressKey(key) {
  const s = String(key);
  const first = s.indexOf(':'), last = s.lastIndexOf(':');
  if (first <= 0 || last <= first) return null;
  return { ent: s.slice(0, first), itemId: s.slice(first + 1, last), platform: s.slice(last + 1) };
}

function readJsonSafe(file) {
  try { return { data: JSON.parse(fs.readFileSync(file, 'utf8')), error: null }; }
  catch (e) { return { data: null, error: `${path.basename(file)}: ${e.code === 'ENOENT' ? '不存在' : e.message}` }; }
}

function listFiles(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name); }
  catch { return []; }
}

function listDirs(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); }
  catch { return []; }
}

function rel(root, file) { return path.relative(root, file).split(path.sep).join('/'); }

// ------------------------------------------------------------------ 各数据源
function readBatchItems(file, sourceErrors) {
  const { data, error } = readJsonSafe(file);
  if (error) { sourceErrors.push(`批次文件读不了：${error}`); return null; }
  const items = Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : null);
  if (!items) return null;
  const clean = items.filter((it) => it && typeof it.enterprise === 'string' && it.id && Array.isArray(it.platforms) && it.platforms.length);
  return clean.length ? clean : null;
}

function loadLocalBatches(root, bounds, sourceErrors) {
  const dir = path.join(root, 'publish-pipeline', 'input');
  let names;
  try { names = fs.readdirSync(dir); }
  catch (e) { sourceErrors.push(`input 批次目录不可读：${e.message}`); return []; }
  const out = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    if (/test|dryrun/i.test(name)) continue;
    if (/^website_(content|config)/.test(name)) continue;
    const file = path.join(dir, name);
    const inferred = inferDateFromName(name);
    let effective = inferred;
    if (inferred) {
      let mtimeDate = null;
      try { mtimeDate = dateOf(fs.statSync(file).mtimeMs); } catch (_) {}
      const farFuture = Date.parse(inferred) - Date.parse(bounds.date) > 60 * 86400000;
      if (mtimeDate && mtimeDate === bounds.date && farFuture) {
        sourceErrors.push(`批次文件名日期可疑：${name} 解析为 ${inferred}，按文件日期 ${mtimeDate} 计入（请修正批次命名）`);
        effective = mtimeDate;
      }
    }
    // 文件名日期是主判据；没写日期时先别丢，读条目 id 再判一次。
    // 1211 实测：example_e-sm-1211-*（本意 261211）发布成功，底账却整批算成计划外。
    if (effective !== bounds.date && inferred) continue;
    const clean = readBatchItems(file, sourceErrors);
    if (!clean) continue;
    if (!inferred) {
      const idDates = clean.map((it) => inferDateFromName(String(it.id)));
      const unique = new Set(idDates);
      if (idDates.some((d) => !d) || unique.size !== 1 || !unique.has(bounds.date)) continue;
      sourceErrors.push(`批次文件名无日期：${name}，按条目 id 日期 ${bounds.date} 计入（请统一命名为 YYYYMMDD/YYMMDD）`);
    }
    out.push({ file: name, path: file, items: clean.map((it) => ({
      id: String(it.id), title: it.title || '', enterprise: it.enterprise,
      platforms: it.platforms.filter((p) => typeof p === 'string'), mode: it.mode || null
    })) });
  }
  return out;
}

function loadProgress(root, sourceErrors) {
  const file = path.join(root, 'publish-pipeline', 'progress.json');
  const { data, error } = readJsonSafe(file);
  if (error) {
    // 1102 I1：「文件不存在」≠「文件读不了」。从没跑过东西的机器（或夹具树）本来就没有
    // progress.json——把它记成数据源坏，会让「零动作」退 3（说脚本坏了），而真话是
    // not-started（业务没跑）。父目录也不在 ⇒ 根指错了，那才算出错。
    // 存在但读不动/不是 JSON 仍旧算出错：那时「查无进度」不可信。
    if (error.endsWith('不存在') && fs.existsSync(path.dirname(file))) return {};
    sourceErrors.push(`progress.json 不可读：${error}`);
    return {};
  }
  return data && typeof data === 'object' ? data : {};
}

function loadFeedWindow(bounds, limit) {
  try { return feed.read({ since: bounds.start, limit: limit || 5000 }).filter((e) => (e.ts || 0) < bounds.end); }
  catch { return []; }
}

function loadGeo(root, date, sourceErrors) {
  const dir = path.join(root, 'publish-pipeline', 'auth-state', 'safety', 'geo');
  const out = [];
  for (const name of listFiles(dir)) {
    if (!name.endsWith('.json') || name === 'session.json' || name.startsWith('take-')) continue;
    const { data, error } = readJsonSafe(path.join(dir, name));
    if (error) { sourceErrors.push(`GEO manifest 读不了：${error}`); continue; }
    if (!data || data.date !== date || typeof data.enterprise !== 'string') continue;
    out.push({
      file: name, enterprise: data.enterprise, phase: data.phase || null,
      target: Number.isSafeInteger(data.target) ? data.target : null,
      articleIds: Array.isArray(data.articleIds) ? data.articleIds.length : 0,
      backfill: data.backfill && typeof data.backfill === 'object' ? Object.keys(data.backfill).length : 0,
      frozen: data.frozen === true
    });
  }
  return out;
}

// GEO 侧的留痕（manifest / 订单记录）是 1023 才上线的：早于最早一条留痕的日子，
// 「查无订单」只能说明**当时还没这套记录**，不能判成「媒体单没发够」。起点从实际文件里扫，
// 不写死日期——写死就会随机制上线日过去而说谎。
function scanGeoEvidenceSince(root) {
  const dir = path.join(root, 'publish-pipeline', 'auth-state', 'safety', 'geo');
  let min = null;
  const take = (d) => { if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && (!min || d < min)) min = d; };
  for (const name of listFiles(dir)) {
    if (!name.endsWith('.json') || name === 'session.json' || name.startsWith('take-')) continue;
    const { data } = readJsonSafe(path.join(dir, name));
    if (data && data.date) take(data.date);
  }
  const od = path.join(dir, 'orders');
  for (const name of listFiles(od)) {
    if (!name.endsWith('.json')) continue;
    const { data } = readJsonSafe(path.join(od, name));
    if (data && data.date) take(data.date);
  }
  return min;
}

function loadOrders(root, date) {
  const dir = path.join(root, 'publish-pipeline', 'auth-state', 'safety', 'geo', 'orders');
  const out = [];
  for (const name of listFiles(dir)) {
    if (!name.endsWith('.json')) continue;
    const { data } = readJsonSafe(path.join(dir, name));
    if (!data || data.date !== date || typeof data.enterprise !== 'string') continue;
    out.push({ enterprise: data.enterprise, phase: data.phase || null, taskId: data.taskId || null, media: data.media || '', articleId: data.articleId || null });
  }
  return out;
}

// 媒体发布映射 / 月度 GEO 媒体台账是**平台订单列表的交付正本**；订单安全记录只是执行侧副本。
// 1209 实测：示例企业A/示例企业C/示例企业D/示例企业B的当日映射表都有 5–40 单，但 orders/ 下没有对应记录，
// 页面因此显示「媒体 0/N」；这属于取数路径漏了交付正本，不是真的没下单。
// 状态口径复用一个判据：「已发布/发布中/已受理/待处理」算投放（countsAsDelivery），拒稿单独计。
const MEDIA_STATUS_PHASE = {
  '已发布': 'accepted', '发布中': 'accepted', '已受理': 'accepted', '待处理': 'accepted',
  '已拒稿': 'rejected', '结果未知': 'uncertain',
};

function dateSection(text, date) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp('^##\\s+' + date + '\\s*$').test(line.trim()));
  if (start < 0) return text;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start + 1, end).join('\n');
}

function mediaRowsInText(text, enterprise, monthlyLedger) {
  const rows = [];
  let statusIdx = -1, titleIdx = -1;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((s) => s.trim());
    if (!cells.length) continue;
    const at = cells.findIndex((c) => /^状态/.test(c));
    if (at >= 0) {
      statusIdx = at;
      titleIdx = cells.findIndex((c) => /^标题/.test(c));
      continue;
    }
    if (statusIdx < 0 || cells.length <= statusIdx) continue;
    const phase = MEDIA_STATUS_PHASE[cells[statusIdx]];
    if (!phase) continue;
    rows.push({
      enterprise, phase, monthlyLedger: !!monthlyLedger,
      title: titleIdx >= 0 && cells[titleIdx] ? cells[titleIdx] : ''
    });
  }
  return rows;
}

function mediaOrdersFromDocs(docs, date) {
  const out = [];
  for (const d of docs || []) {
    if (d.category !== 'media-map' || !/媒体发布映射|GEO媒体台账/.test(d.name)) continue;
    const enterprise = d.name.split('-')[0];
    if (!enterprise) continue;
    let text = '';
    try { text = fs.readFileSync(d.path, 'utf8').slice(0, MAX_DOC_BYTES); } catch (_) { continue; }
    out.push(...mediaRowsInText(dateSection(text, date), enterprise, /GEO媒体台账/.test(d.name)));
  }
  // 1209：同一篇拒稿后换媒体/换 id 重投成功时，历史拒稿行只是过程，不该继续把客户锁成
  // MEDIA_REJECTED（示例企业F 4 张拒稿单 + 2 张成功重投单曾被算成「4 单还在拒」）。
  // 只按「企业+标题」抑制有成功后续的拒稿；标题缺失或确实没有成功单的拒稿照旧单列。
  const acceptedTitles = new Set();
  for (const r of out) {
    if (r.title && r.phase === 'accepted') acceptedTitles.add(`${r.enterprise}|${r.title}`);
  }
  return out.filter((r) => !(r.title && r.phase === 'rejected' && acceptedTitles.has(`${r.enterprise}|${r.title}`)));
}

function loadDailyLog(root, date) {
  const file = path.join(root, 'publish-pipeline', 'daily-run-log.json');
  const { data } = readJsonSafe(file);
  if (!data || !data.runs || typeof data.runs !== 'object') return [];
  return Object.values(data.runs).filter((r) => r && r.date === date).map((r) => ({
    customer: r.customer || '', status: r.status || '', note: r.note || '', at: r.at || ''
  }));
}

function loadDocs(root, bounds) {
  const dir = path.join(root, '产物库', '文档');
  const out = [];
  // 1101 起产物库按 企业/YYYY-MM 分层；只读第一层会让归档后的交付物全部「消失」（1209 实测）。
  // includeOps 同时纳入 _运营/<子类>/<月份>/，如客户机发布状态与每日链接汇总。
  const month = bounds.date.slice(0, 7).replace('-', '');
  for (const file of docscan.iterDocMd('*.md', dir, { includeOps: true })) {
    const name = path.basename(file);
    if (name.endsWith('.bak') || name.startsWith('交付索引')) continue;
    // 月台账（GEO媒体台账-YYYYMM.md）整月只有一份，靠内部日期节区分；不按日名过滤。
    const monthlyLedger = /GEO媒体台账-\d{6}\.md$/.test(name) && name.includes(month);
    if (!name.includes(bounds.compact) && !monthlyLedger) continue;
    // 1112：扫描目录之后文件可能被瘦身/人工清掉，statSync 的 ENOENT 会让整个 collect 失败（/api/delivery 500）。
    let size = 0;
    try { size = fs.statSync(file).size; } catch (_) { continue; }
    out.push({ name, path: file, category: docCategory(name), size });
  }
  return out;
}

function docCategory(name) {
  if (/每日发布结果|自媒体发布|顺企网发布/.test(name)) return 'result';
  if (name.includes('链接汇总')) return 'links';
  if (/媒体发布映射|GEO媒体台账/.test(name)) return 'media-map';
  if (name.includes('客户机发布状态')) return 'client-board';
  if (name.includes('GEO后台成稿')) return 'drafts';
  return 'other';
}

function inferEnterpriseFromBatch(file) {
  const { data } = readJsonSafe(file);
  if (!Array.isArray(data)) return null;
  const found = new Set();
  for (const item of data) for (const img of (item && Array.isArray(item.images) ? item.images : [])) {
    const m = /[\\/]企业配图[\\/]([^\\/]+)[\\/]/.exec(String(img || ''));
    if (m && m[1]) found.add(m[1]);
  }
  return found.size === 1 ? [...found][0] : null;
}

function loadWebsite(root, bounds, sourceErrors) {
  const configs = listFiles(path.join(root, 'publish-pipeline', 'input'))
    .filter((n) => /^website_config_.*\.json$/.test(n) && inferDateFromName(n) === bounds.date)
    .map((n) => { const { data } = readJsonSafe(path.join(root, 'publish-pipeline', 'input', n)); return data && data.enterprise ? data.enterprise : null; })
    .filter(Boolean);
  let ent = configs.length === 1 ? configs[0] : null;
  const configEnt = ent;
  if (configs.length > 1) sourceErrors.push(`当日有 ${configs.length} 份官网配置，无法唯一判定官网链路属于哪家企业`);
  const out = { geo: null, official: null, officialByEnterprise: {} };

  const geoReport = path.join(root, 'publish-pipeline', 'out', `geo_${bounds.compact}`, 'website_report.json');
  if (fs.existsSync(geoReport)) {
    const { data } = readJsonSafe(geoReport);
    if (Array.isArray(data)) {
      out.geo = {
        enterprise: ent, total: data.length,
        published: data.filter((x) => x && x.published === true).length,
        saved: data.filter((x) => x && x.saved === true).length,
        report: geoReport
      };
    }
  }
  // 官方发布报告：旧命名 official_publish_<date>-*.json 每次只落一份、按下标取最新；
  // 1209 起同一天可能有多家企业各发一批（示例企业A 10 篇 + 示例企业F 4 篇）。企业专属报告用
  // official_<企业>_<date>-*.json，旧代码不会把它当「最新一份」而挤掉别家，新代码按企业聚合。
  const official = listFiles(path.join(root, '临时文件'))
    .filter((n) => n.endsWith('.json') && (
      n.startsWith(`official_publish_${bounds.compact}-`) ||
      (n.startsWith('official_') && n.includes(`_${bounds.compact}-`))
    ))
    .sort();
  if (official.length) {
    // 旧口径「当天最新一份」只从 legacy 命名里选；带企业前缀的报告不得把别家的那份顶掉。
    const legacyOfficial = official.filter((n) => n.startsWith(`official_publish_${bounds.compact}-`));
    const legacyPick = (legacyOfficial.length ? legacyOfficial : official).slice(-1)[0];
    const file = path.join(root, '临时文件', legacyPick);
    const { data } = readJsonSafe(file);
    if (data && typeof data === 'object') {
      // example 的官方发布报告不带企业名，且 11 月后不再落 website_config；
      // 从报告指向的内容批次图片路径反推企业（只认唯一企业，多个就保持 null）。
      if (!ent && typeof data.input === 'string') {
        const inputFile = path.isAbsolute(data.input) ? data.input : path.join(root, data.input);
        ent = inferEnterpriseFromBatch(inputFile);
      }
      out.official = {
        enterprise: ent, total: Number(data.total) || 0, ok: Number(data.ok) || 0,
        skipped: Number(data.skipped) || 0, fail: Number(data.fail) || 0, report: file, file: legacyPick
      };
    }

    // 按企业聚合当天全部官方报告；同一 input 批次重跑只取最新一份，避免把 8/10、10/10 两份相加。
    const buckets = new Map();
    for (const name of official) {
      const reportFile = path.join(root, '临时文件', name);
      const parsed = readJsonSafe(reportFile).data;
      if (!parsed || typeof parsed !== 'object') continue;
      let owner = parsed.enterprise || null;
      if (!owner && typeof parsed.input === 'string') {
        const inputFile = path.isAbsolute(parsed.input) ? parsed.input : path.join(root, parsed.input);
        owner = inferEnterpriseFromBatch(inputFile);
      }
      if (!owner) owner = configEnt;
      if (!owner) continue;
      const batchKey = typeof parsed.input === 'string' ? parsed.input : name;
      if (!buckets.has(owner)) buckets.set(owner, new Map());
      buckets.get(owner).set(batchKey, {
        total: Number(parsed.total) || 0,
        ok: Number(parsed.ok) || 0,
        skipped: Number(parsed.skipped) || 0,
        fail: Number(parsed.fail) || 0,
        report: reportFile,
        file: name
      });
    }
    for (const [owner, byBatch] of buckets) {
      const rows = [...byBatch.values()];
      out.officialByEnterprise[owner] = {
        enterprise: owner,
        total: rows.reduce((n, r) => n + r.total, 0),
        ok: rows.reduce((n, r) => n + r.ok, 0),
        skipped: rows.reduce((n, r) => n + r.skipped, 0),
        fail: rows.reduce((n, r) => n + r.fail, 0),
        report: rows[rows.length - 1].report,
        file: rows[rows.length - 1].file,
        files: rows.map((r) => r.file)
      };
    }
  }
  return out;
}

function loadMediaTotals(root) {
  const file = path.join(root, '.workbuddy', 'skills', 'geo-article-publish', 'references', 'media-plan.json');
  const { data } = readJsonSafe(file);
  const out = {};
  if (data && typeof data === 'object') {
    for (const [k, v] of Object.entries(data)) out[k] = v && Number.isSafeInteger(v.total) ? v.total : null;
  }
  return out;
}

function loadOnboarding(root) {
  const dir = path.join(root, 'publish-pipeline', 'customers');
  const rows = [];
  const errors = [];
  for (const name of listFiles(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const { data, error } = readJsonSafe(file);
    if (error) { errors.push(`${name}: ${error}`); continue; }
    rows.push({ ...data, _file: name, _path: file });
  }
  return { rows, errors, dirExists: fs.existsSync(dir) };
}

const gitCache = new Map();

function gitExe(root) {
  const bundled = path.join(root, 'runtime', 'git', 'cmd', 'git.exe');
  return fs.existsSync(bundled) ? bundled : 'git';
}

function gitShow(root, repo, revPath, sourceErrors) {
  // 1112：key 带上裸仓 HEAD 指纹。旧 key 只有 repo|revPath，30s TTL 内客户机 push 新 bundle
  // 仍返回旧 progress（页面 60s 自刷新会连吃两份缓存）——「刚回传完看不出来」正是自刷新的反面。
  let headStamp = '';
  try { headStamp = String(fs.statSync(path.join(repo, 'HEAD')).mtimeMs); } catch (_) {}
  const key = `${repo}|${revPath}|${headStamp}`;
  const hit = gitCache.get(key);
  if (hit && Date.now() - hit.at < GIT_TTL_MS) {
    if (hit.error) sourceErrors.push(hit.error);
    return hit.value;
  }
  let value = null, error = null;
  try {
    const raw = execFileSync(gitExe(root), ['-c', 'safe.directory=*', '--git-dir', repo, 'show', `HEAD:${revPath}`],
      { encoding: 'utf8', timeout: 20000, maxBuffer: 40 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    value = JSON.parse(raw);
  } catch (e) {
    error = `客户机裸仓 ${path.basename(repo)} 的 ${revPath} 读不到：${String(e.message).split('\n')[0]}`;
    sourceErrors.push(error);
    value = null;
  }
  gitCache.set(key, { at: Date.now(), value, error });
  return value;
}

// 告警行是外部机**墙上时间**；Date.parse('YYYY-MM-DDTHH:mm:ss') 在 TZ=UTC 下按 UTC 解析，
// 与 progress.ts（epoch 绝对毫秒）比较会把「告警之后的 done」判成之前 ⇒ NEEDS-AUTH 锁一整天。
function localWallMs(day, time) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const t = /^(\d{2}):(\d{2}):(\d{2})$/.exec(time);
  if (!d || !t) return Date.parse(`${day}T${time}`) || 0;
  return new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2]), Number(t[3])).getTime();
}

// 告警行形态（客户机任务书第 9 步写的）：
//   2026-10-23 07:51:16 COMPLETE batch=ld-1023-sh ent=示例企业D done=6/8 PARTIAL note=…
//   2026-10-23 04:48:24 CREATE-DONE batch=ld-1023-sq ent=示例企业D sq=30 sh=8 created_md=38
//   2026-10-23 07:37:17 NEEDS-AUTH 示例企业D shunqi ret=noCredential … note=…
function parseClientAlerts(text, date) {
  const lines = String(text || '').split(/\r?\n/);
  const parsed = [];
  for (const line of lines) {
    const m = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+([A-Z][A-Z-]*)\s+(.*)$/.exec(line.trim());
    if (!m || m[1] !== date) continue;
    const [, day, time, tag, rest] = m;
    const done = /done=(\d+)\/(\d+)/.exec(rest);
    parsed.push({
      time, at: localWallMs(day, time), tag,
      batch: (/batch=(\S+)/.exec(rest) || [])[1] || null,
      ent: (/ent=(\S+)/.exec(rest) || [])[1] || null,
      done: done ? Number(done[1]) : null,
      total: done ? Number(done[2]) : null,
      partial: /\bPARTIAL\b/.test(rest),
      needsAuth: tag === 'NEEDS-AUTH' || /NEEDS-AUTH/.test(rest),
      platform: (/\b(shunqi|sohu|toutiao|baijiahao|zhihu|weixin|kuaishou|weibo|csdn|netease|bilibili|xiaohongshu|douyin|channels|yidian)\b/.exec(rest) || [])[1] || null,
      note: ((/note=(.*)$/.exec(rest) || [])[1] || rest).slice(0, 300),
      createPlan: tag === 'CREATE-DONE' ? parseCreatePlan(rest) : null
    });
  }
  return parsed;
}

function parseCreatePlan(rest) {
  const out = {};
  const re = /([a-z]+)=(\d+)/g;
  let m;
  while ((m = re.exec(rest))) {
    if (m[1] === 'created' || m[1] === 'md') continue;
    if (/^(sq|sh|tt|zb|wj|ks|wb|cs|ne|bl|xh|dy|ch|yd)$/.test(m[1])) out[m[1]] = Number(m[2]);
  }
  return out;
}

function readHeartbeat(file) {
  const { data } = readJsonSafe(file);
  if (!data || typeof data !== 'object') return null;
  return {
    ts: data.ts || null, lane: data.lane || null, wsVer: data.wsVer || null,
    pollerSha8: data.pollerSha8 || null, svc9876: data.svc9876 === true,
    pendingLeft: Number(data.pendingLeft) || 0, pendingDelivery: Number(data.pendingDelivery) || 0,
    uncertain: Number(data.uncertain) || 0, diskFreeGb: typeof data.diskFreeGb === 'number' ? data.diskFreeGb : null
  };
}

// 共享位上的目标版本：客户机按周更对齐，所以「今天还在旧版本」是事实不是故障 ⇒ 记提醒；
// 「漂移了几天」没有历史源（心跳文件只有当下这一份），报告里就照实这么说，不编天数。
function readChannelTarget(opsRoot, shareRoot) {
  const root = shareRoot || process.env.WB_SHARE_ROOT || path.join(path.dirname(opsRoot), 'deploy');
  const file = path.join(root, 'updates', 'LATEST.txt');
  try {
    const v = fs.readFileSync(file, 'utf8').trim();
    return v ? { version: v, file } : null;
  } catch { return null; }
}

function loadClient(root, opsRoot, bounds, now, sourceErrors) {
  if (!fs.existsSync(opsRoot)) { sourceErrors.push(`客户机通道目录不存在：${opsRoot}`); return []; }
  const retRoot = path.join(opsRoot, 'return');
  const names = new Set([
    ...listDirs(opsRoot).filter((n) => !['return', 'secrets', 'tokens'].includes(n) && !n.startsWith('_')),
    ...listDirs(retRoot).filter((n) => !n.startsWith('_'))
  ]);
  const out = [];
  for (const machine of [...names].sort()) {
    const ret = path.join(retRoot, machine);
    const repoDir = path.join(opsRoot, machine);
    const repo = listDirs(repoDir).find((n) => n.endsWith('.git')) || null;
    const alertsFile = path.join(ret, 'opencode_channel_alerts.log');
    let alerts = [];
    if (fs.existsSync(alertsFile)) {
      try { alerts = parseClientAlerts(fs.readFileSync(alertsFile, 'utf8'), bounds.date); }
      catch (e) { sourceErrors.push(`${machine} 告警日志读不了：${e.message}`); }
    }
    // 回执可以人工结案：<return>/<machine>/receipt-ack.json 里按 id 写理由（只读诊断返回非 0、
    // 白名单拒绝、已被后续命令覆盖、进程根本没启动…）。结案只影响「要不要人处理」，回执文件一个都不删，
    // 审计仍在原地——1026 实测 9 条非 0 回执里没有一条需要动客户机，却天天占着一条 ⚠。
    const ackData = readJsonSafe(path.join(ret, 'receipt-ack.json')).data || {};
    const acks = ackData.acks && typeof ackData.acks === 'object' ? ackData.acks : {};
    const receipts = [];
    for (const [lane, dir] of [['system', 'inbox-out'], ['user', 'inbox-user-out']]) {
      for (const name of listFiles(path.join(ret, dir))) {
        if (!name.endsWith('.json') || !name.includes(bounds.compact)) continue;
        const { data } = readJsonSafe(path.join(ret, dir, name));
        if (!data) continue;
        const id = data.id || name.replace(/\.json$/, '');
        const ack = Object.prototype.hasOwnProperty.call(acks, id) ? acks[id] : null;
        receipts.push({
          id, lane, exit: Number.isSafeInteger(data.exit) ? data.exit : null, timedOut: data.timedOut === true,
          acked: !!ack, ackReason: ack && ack.reason ? String(ack.reason) : null
        });
      }
    }
    let progress = null;
    if (repo) progress = gitShow(root, path.join(repoDir, repo), 'publish-pipeline/progress.json', sourceErrors);
    const hbSystem = readHeartbeat(path.join(ret, 'heartbeat.json'));
    const hbUser = readHeartbeat(path.join(ret, 'heartbeat-user.json'));
    // 1207: customer machines only report RULE consistency, not package-version lag.
    const rulesState = readJsonSafe(path.join(ret, 'rules-state.json')).data || null;
    const hasHb = (h) => !!(h && (h.ts || h.wsVer || h.svc9876 || h.pendingLeft || h.pendingDelivery || h.uncertain || h.diskFreeGb != null));
    out.push({
      machine,
      repo: repo ? path.join(repoDir, repo) : null,
      heartbeats: { system: hbSystem, user: hbUser },
      alerts, receipts, progress, rulesState,
      // 1112：两道心跳都算证据；空对象 {} 不算（旧实现 readHeartbeat({}) 也返回非 null ⇒ 误判「有证据」）。
      hasEvidence: alerts.length > 0 || receipts.length > 0 || hasHb(hbSystem) || hasHb(hbUser)
    });
  }
  return out;
}

// 1102 I5：顺企日班（示例企业A五账号矩阵；1111 起 22:05 起哨，旧名 04:30）进底账。
// 为什么：它是当天最大的一块产出（目标 310 篇），而旧底账完全看不见——索引里只有 06:00 的 17 篇，
// 客户查「今天发了多少」会以为停了。目标/已发的算法不在这里另写一份，直接用 lib/shunqi-progress
// （与 shunqi_round_ledger.js 同一份判据）；台账只提供 status/note（谁跑的、封没封顶）。
const SHUNQI_ENTERPRISE = '示例企业A';   // 目标表本身就是这家的（cron/example_a-shunqi-daily-target.json）
function loadShunqi(root, date) {
  // 目标表原样带出：已发数要**合并公司机 + 客户机的 progress** 才算得准（顺企跑在示例企业A机上），
  // 汇总留给 buildCustomer（那里才知道这台客户机归谁）。
  const targetFile = path.join(root, 'publish-pipeline', 'cron', 'example_a-shunqi-daily-target.json');
  let target = null;
  try { target = JSON.parse(fs.readFileSync(targetFile, 'utf8')); }
  catch (e) { return { error: `顺企目标表读不到（${targetFile}）：${e.code === 'ENOENT' ? '不存在' : e.message}` }; }
  let ledgerRow = null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root, 'publish-pipeline', 'auth-state', 'shunqi-matrix-0430-ledger.json'), 'utf8'));
    ledgerRow = (j.runs || []).filter((r) => r.date === date).pop() || null;
  } catch (_) { /* 台账读不到：status 显示「无记录」，目标/已发照常给 */ }
  return {
    target,
    status: ledgerRow ? (ledgerRow.status || null) : null,
    note: ledgerRow ? String(ledgerRow.note || '') : null,
    at: ledgerRow ? String(ledgerRow.at || '') : null
  };
}

function loadSkipHits(root, date) {
  try { return skipDays.hitsFor(path.join(root, 'publish-pipeline', 'skip-days.json'), date); }
  catch (e) { return { error: `跳过日台账读不到（当天是否停摆无从判断）：${e.message}` }; }
}

function loadSources(opts) {
  const { root, bounds, now } = opts;
  const sourceErrors = [];
  const feedEvents = loadFeedWindow(bounds);
  let weekEvents = [];
  try { weekEvents = feed.read({ since: now - 7 * DAY_MS, limit: 5000 }); } catch { weekEvents = []; }
  const docs = loadDocs(root, bounds);
  return {
    localBatches: loadLocalBatches(root, bounds, sourceErrors),
    progress: loadProgress(root, sourceErrors),
    feedEvents,
    weekEvents,
    geoManifests: loadGeo(root, bounds.date, sourceErrors),
    orders: loadOrders(root, bounds.date),
    mediaMapOrders: mediaOrdersFromDocs(docs, bounds.date),
    geoEvidenceSince: scanGeoEvidenceSince(root),
    dailyLog: loadDailyLog(root, bounds.date),
    docs,
    website: loadWebsite(root, bounds, sourceErrors),
    mediaTotals: loadMediaTotals(root),
    shunqi: loadShunqi(root, bounds.date),
    skipHits: (() => { const h = loadSkipHits(root, bounds.date); if (h && h.error) { sourceErrors.push(h.error); return []; } return h; })(),
    onboarding: loadOnboarding(root),
    client: loadClient(root, opts.opsRoot, bounds, now, sourceErrors),
    channelTarget: readChannelTarget(opts.opsRoot, opts.shareRoot),
    // 1112：远程实例策略只由 collect()（生产入口）注入；测试直调 loadSources() 时不注入，旧判据保持可红可绿。
    remote: opts.remote || null,
    // gitShow 的 30s 失败缓存每次命中都会重复 push 同一条错误；报告层去重，避免 DELIVERY-SOURCE-BAD 虚增。
    sourceErrors: [...new Set(sourceErrors)]
  };
}

// ------------------------------------------------------------------ 聚合
function customerSet(sources) {
  const set = new Set();
  // 账号位一律归到主企业：底账只出一行「客户」，账号明细由 buildFamily 挂 accounts[]。
  const add = (x) => { if (typeof x === 'string' && x.trim()) set.add(alias.canonicalOf(x)); };
  for (const r of sources.onboarding.rows) add(r.enterprise);
  for (const b of sources.localBatches) for (const it of b.items) add(it.enterprise);
  for (const m of sources.geoManifests) add(m.enterprise);
  for (const o of sources.orders) add(o.enterprise);
  for (const c of sources.client) for (const a of c.alerts) add(a.ent);
  for (const r of sources.dailyLog) if (r.customer && r.customer !== 'all') add(r.customer);
  if (sources.website.geo) add(sources.website.geo.enterprise);
  if (sources.website.official) add(sources.website.official.enterprise);
  for (const owner of Object.keys(sources.website.officialByEnterprise || {})) add(owner);
  return [...set].sort();
}

// 1102 H2：承接方是**按平台**的事，不是按客户一刀切。
// 旧实现拿 socialRunBy 给整家客户贴标签：示例企业A写 socialRunBy=client + platforms=[shunqi]，
// 于是 06:00 公司机跑的 17 篇也被记成「客户机 example_a 产出」，客户机通道目录还是空的 ⇒
// 又报 CLIENT_EVIDENCE_MISSING / CLIENT_NO_HEARTBEAT 两条假警报，而客户机真跑的顺企 139 篇不可见。
// 规则：platformRunBy 里写了的按它；没写的按 socialRunBy（兼容旧清单，不改行为）。
function runByFor(row, platform) {
  if (!row) return 'company';
  const map = (row && row.platformRunBy) || {};
  if (platform && map[platform]) return map[platform];
  return row.socialRunBy || 'company';
}

function machineForEnterprise(sources, ent) {
  const row = sources.onboarding.rows.find((r) => r.enterprise === ent);
  if (row && row.machine) return row.machine;
  const hit = sources.client.find((c) => c.alerts.some((a) => a.ent === ent));
  return hit ? hit.machine : null;
}

function collectDayProgress(progress, bounds, ent) {
  const out = new Map();
  for (const [key, v] of Object.entries(progress || {})) {
    if (!v || typeof v !== 'object') continue;
    const k = parseProgressKey(key);
    if (!k || k.ent !== ent) continue;
    if (!(Number(v.ts) >= bounds.start && Number(v.ts) < bounds.end)) continue;
    out.set(`${k.itemId}:${k.platform}`, { key, ...k, status: v.status, url: sanitizeUrl(v.url), rawUrl: v.url || null, mode: v.mode || null, err: v.err || null, ts: Number(v.ts) });
  }
  return out;
}

function collectFeedStatuses(events, ent) {
  const out = new Map();
  for (const e of events || []) {
    if (e.phase !== 'item-end' || e.ent !== ent) continue;
    const k = `${e.itemId}:${e.platform}`;
    const prev = out.get(k);
    if (!prev || (e.ts || 0) >= prev.ts) out.set(k, { key: k, status: e.status, url: sanitizeUrl(e.url), mode: e.mode || null, ts: Number(e.ts) || 0, title: e.title || '' });
  }
  return out;
}

function clientBatches(clientRows, ent) {
  const batches = new Map();
  const authIssues = [];
  for (const row of clientRows) {
    for (const a of row.alerts) {
      if (a.ent && a.ent !== ent) continue;
      if (a.needsAuth) authIssues.push({ machine: row.machine, batch: a.batch, platform: a.platform, note: a.note, time: a.time, at: a.at });
      if (a.tag === 'CREATE-DONE' && a.createPlan) {
        const prefix = (a.batch || '').replace(/-[^-]+$/, '');
        for (const [lane, n] of Object.entries(a.createPlan)) {
          const id = `${prefix}-${lane}`;
          if (!batches.has(id)) batches.set(id, { batch: id, machine: row.machine, planned: n, done: 0, hasResult: false, partial: false, reasons: [] });
          else batches.get(id).planned = Math.max(batches.get(id).planned, n);
        }
      }
      // 收尾行有三种写法（10-20/10-23 实测）：COMPLETE、COMPLETE-PARTIAL、COMPLETE-EXTRA（人工补发后追加）。
      // 同一批会先 6/8 再 8/8 —— 取最大完成数；后来的行才是本批最终判词，旧的 PARTIAL 理由不再保留。
      if (/^COMPLETE(-PARTIAL|-EXTRA)?$/.test(a.tag) && a.batch && a.total != null) {
        const cur = batches.get(a.batch) || { batch: a.batch, machine: row.machine, planned: a.total, done: 0, hasResult: false, partial: false, reasons: [] };
        cur.machine = row.machine;
        cur.planned = Math.max(cur.planned, a.total);
        cur.done = Math.max(cur.done, a.done);
        cur.hasResult = true;
        cur.partial = cur.done < cur.planned;
        cur.reasons = cur.partial ? [a.note] : [];
        batches.set(a.batch, cur);
      }
    }
  }
  return { batches: [...batches.values()], authIssues };
}

function clientProgressRows(clientRows, ent, bounds) {
  const out = new Map();
  for (const row of clientRows) {
    for (const [key, v] of Object.entries(row.progress || {})) {
      if (!v || typeof v !== 'object') continue;
      const k = parseProgressKey(key);
      if (!k || k.ent !== ent) continue;
      if (!(Number(v.ts) >= bounds.start && Number(v.ts) < bounds.end)) continue;
      out.set(`${k.itemId}:${k.platform}`, { key, ...k, status: v.status, url: sanitizeUrl(v.url), mode: v.mode || null, err: v.err || null, ts: Number(v.ts), machine: row.machine });
    }
  }
  return out;
}

// 产物文件名的主体前缀不一定等于客户名：链接汇总表一直按发稿渠道命名
// （`示例企业A顺企网-链接汇总-20261127.md`），底账按客户名找就会漏（1127 实测：文件在，仍报 NO_DELIVERY_DOC）。
// 别名只影响「找文档」，不参与账户、统计与配额口径。
const DOC_PREFIX_ALIASES = { '示例企业A': ['示例企业A顺企网'] };

function docFor(docs, ent, category) {
  const prefixes = [ent, ...(DOC_PREFIX_ALIASES[ent] || [])];
  return docs.filter((d) => d.category === category && prefixes.some((p) => d.name.startsWith(p + '-')));
}

function resultDocHasLinks(root, ent, docs) {
  const hits = docFor(docs, ent, 'result');
  for (const d of hits) {
    try {
      const text = fs.readFileSync(d.path, 'utf8').slice(0, MAX_DOC_BYTES);
      if (/链接汇总/.test(text) || /https?:\/\//.test(text)) return d;
    } catch { /* 读不到就当没有，交给上层记缺口 */ }
  }
  return null;
}

function dedupeAnomalies(list) {
  const seen = new Set();
  const out = [];
  for (const a of list) {
    const key = `${a.severity}|${a.code}|${a.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out;
}

function buildCustomer(ctx) {
  const { ent, sources, bounds, now, isToday } = ctx;
  const anomalies = [];
  const push = (severity, code, message, evidence) => anomalies.push({ severity, code, message, evidence: evidence || null });

  const remote = ctx.remote || sources.remote || { mode: 'legacy-return', machines: [], instances: [], relay: {} };
  const row = sources.onboarding.rows.find((r) => r.enterprise === ent) || null;
  const clientRows = sources.client.filter((c) => machineForEnterprise(sources, ent) === c.machine || c.alerts.some((a) => a.ent === ent));
  // 客户级 runBy 先按清单给个初值，等 per-platform 汇总出来再定稿（可能是 mixed）
  let runBy = row ? (row.socialRunBy || null) : (clientRows.length ? 'client' : 'company');
  const machine = row && row.machine ? row.machine : (clientRows[0] ? clientRows[0].machine : null);
  const controlMode = remoteInstances.modeFor(machine, remote);
  const remoteControlled = controlMode === remoteInstances.CONTROL_MODE;

  // ---- 计划：本地批次
  const planned = new Map();
  const batchFiles = [];
  for (const b of sources.localBatches) {
    for (const it of b.items) {
      if (it.enterprise !== ent) continue;
      batchFiles.push(b.file);
      for (const p of it.platforms) planned.set(`${it.id}:${p}`, { itemId: it.id, platform: p, title: it.title, batch: b.file });
    }
  }
  const dayProgress = collectDayProgress(sources.progress, bounds, ent);
  const feedStatus = collectFeedStatuses(sources.feedEvents, ent);
  const cProg = clientProgressRows(clientRows, ent, bounds);
  const { batches: cBatches, authIssues } = clientBatches(clientRows, ent);
  // 告警可以解除：批次的后续收尾行补到计划数，或该平台在告警之后已有 done（草稿也算，群发另由 DRAFT_PENDING 提醒）。
  // 没有这条，一条 NEEDS-AUTH 会把客户锁一整天——1026 示例企业D扫码补跑进草稿箱后仍显示阻塞，就是被 06:04 那条挂住。
  const liveAuth = authIssues.filter((a) => {
    if (a.batch) {
      const b = cBatches.find((x) => x.batch === a.batch);
      return !(b && b.hasResult && b.done >= b.planned);
    }
    if (!a.platform || !Number.isFinite(a.at)) return true;
    for (const rec of cProg.values()) {
      if (rec.platform === a.platform && DONE_STATUS.has(rec.status) && Number(rec.ts) > a.at) return false;
    }
    return true;
  });

  // 1102 I7-9b：同一个 key 可能三个来源都有记录。旧实现按 feed→client→local **无条件覆盖**，
  // 于是「1 分钟前的 failed」被「1 小时前的 done」盖掉 ⇒ failed=0、当天还判 complete。
  // 现在按 ts 取最新；同一秒内失败优先——刚失败不该被同一秒的成功抹掉。
  const executed = new Map();
  const mergeExec = (key, rec, source) => {
    const cand = { ...rec, source };
    const prev = executed.get(key);
    if (!prev) { executed.set(key, cand); return; }
    const ta = Number(prev.ts) || 0;
    const tb = Number(cand.ts) || 0;
    const newer = tb > ta || (tb === ta && FAIL_STATUS.has(cand.status) && !FAIL_STATUS.has(prev.status));
    if (newer) executed.set(key, cand);
  };
  for (const [key, rec] of feedStatus) mergeExec(key, rec, 'feed');
  for (const [key, rec] of cProg) mergeExec(key, rec, 'client');
  for (const [key, rec] of dayProgress) mergeExec(key, rec, 'local');

  const done = [];
  const failed = [];
  const missing = [];
  const draftOnly = [];
  const noLink = [];
  const settle = (key, rec, platform) => {
    if (DONE_STATUS.has(rec.status)) {
      done.push({ key, platform, source: rec.source });
      if (rec.mode === 'draft') draftOnly.push(key);
      else if (!rec.url && !NO_PUBLIC_URL.has(platform)) noLink.push(key);
    } else if (FAIL_STATUS.has(rec.status)) {
      failed.push({ key, platform, status: rec.status, err: rec.err || null, source: rec.source });
    }
  };
  for (const [key, p] of planned) {
    const rec = executed.get(key);
    if (!rec) { missing.push({ key, title: p.title, batch: p.batch }); continue; }
    settle(key, rec, rec.platform || p.platform);
    if (!DONE_STATUS.has(rec.status) && !FAIL_STATUS.has(rec.status)) missing.push({ key, title: p.title, batch: p.batch, status: rec.status });
  }
  const unplanned = [];
  for (const [key, rec] of executed) {
    if (planned.has(key)) continue;
    // 客户机的 progress 条目天然不在本地 planned 里（本地计划只来自 input/*.json）；
    // 把它们全塞进 unplanned 会让示例企业D这类纯客户机客户显示「计划外补发 38」，
    // 与同一行的 planned 38/done 38 自相矛盾。只把**本地/事件流**的额外条目算计划外。
    // 1209：没有客户机批次收尾行的客户机 progress（示例企业A顺企 28 条）不能并进公司机 social.done，
    // 否则页面出现「45/17」；顺企有独立的 shunqi 目标/剩余口径。有客户机批次的（示例企业D）仍按原口径。
    if (rec.source === 'client' && planned.size > 0 && !cBatches.length) continue;
    if (rec.source !== 'client') unplanned.push(key);
    settle(key, rec, rec.platform);
  }

  // 客户机告警的计划数与收尾行是同一批工作的另一种记法：计划并进 planned、缺口并进 missing，
  // 但 done 一律只数裸仓 progress —— 两边都加会把同 6 篇算成 12 篇。
  //
  // 1102 I7-9a：旧实现按**批次**用告警自报数算缺口，而 done 只数逐条进度，两把尺子一混就出现
  //   planned=2 / done=1 / missing=0（告警说 2/2，逐条只有 1 条 done）——缺口被自报数抵消。
  // 规则：**该平台有逐条记录就以逐条为准**（告警那句 done=x/y 是自报；1102 顺企那轮正是
  // 「自报 complete、实际差 4 篇」把整班锁死）；该平台一条逐条记录都没有时才退回告警计数，
  // 否则纯客户机（示例企业D只有收尾行）会凭空多出 38 条缺口。
  // 批次 id 的泳道后缀：`-sq`=顺企单平台（逐条 progress 可按平台核对）；
  // `-sh`=社交多平台（微信/搜狐/百家/知乎…），逐条进度没有批次号，只能按批次收尾行计数。
  // 1211 修：旧把 `-sh` 映射成 sohu，只数到 2 条就报 6 篇缺口，示例企业D因此被误判 37/38。
  const LANE_PLATFORM = { sq: 'shunqi' };
  const lanePlatform = (batch) => {
    const m = /-(sq|sh)$/.exec(batch || '');
    return m ? LANE_PLATFORM[m[1]] : null;
  };
  const cItemRows = [...cProg.values()];
  const clientAlertPlanned = cBatches.reduce((a, b) => a + (b.planned || 0), 0);
  let clientDone = 0;        // 逐条证据里的完成数（只统计有逐条记录的批次）
  let clientItemFailed = 0;
  let clientShortfall = 0;   // 批次收尾行口径的缺口（用于 social.missing）
  let clientItemShortfall = 0; // 逐条证据能证明的缺口（只对单平台批次成立）
  for (const b of cBatches) {
    const plat = lanePlatform(b.batch);
    const items = plat ? cItemRows.filter((r) => r.platform === plat) : [];
    const byItems = items.length > 0;
    const itemDone = items.filter((r) => DONE_STATUS.has(r.status)).length;
    const itemFail = items.filter((r) => FAIL_STATUS.has(r.status)).length;
    if (byItems) {
      clientDone += itemDone;
      clientItemFailed += itemFail;
      clientItemShortfall += Math.max(0, (b.planned || 0) - (itemDone + itemFail));
    }
    // 多平台社交批次（-sh）没有批次号可回连逐条 progress：信收尾行，不信按单平台过滤出的子集。
    const covered = byItems ? itemDone + itemFail : (b.hasResult ? b.done : 0);
    clientShortfall += Math.max(0, (b.planned || 0) - covered);
  }
  // 1102 H2：按平台算承接方与三类计数（计划/完成/失败/缺口），客户级 runBy 由它汇总：
  // 全部同一边 ⇒ 那个值；两边都有 ⇒ mixed（渲染层按平台分别标注）。
  const byPlat = new Map();
  const bumpPlat = (p, k) => {
    if (!p) return;
    const o = byPlat.get(p) || { planned: 0, done: 0, failed: 0, missing: 0 };
    o[k] += 1;
    byPlat.set(p, o);
  };
  for (const p of planned.values()) bumpPlat(p.platform, 'planned');
  for (const d of done) bumpPlat(d.platform, 'done');
  for (const f of failed) bumpPlat(f.platform, 'failed');
  for (const m of missing) bumpPlat(String(m.key || '').split(':').pop(), 'missing');
  const platformRunBy = {};
  for (const [p, o] of byPlat) platformRunBy[p] = Object.assign({}, o, { runBy: runByFor(row, p) });
  // 清单里写了的也算数：示例企业A今天顺企一条记录都没有，但 shunqi 确实交给客户机了 ⇒ 仍是 mixed，
  // 不能因为「今天没跑」就把客户机这条线从承接标注里抹掉。
  const declaredRunBy = row && row.platformRunBy ? Object.values(row.platformRunBy) : [];
  const runBySet = new Set(declaredRunBy.concat(Object.values(platformRunBy).map((x) => x.runBy)));
  if (runBySet.size > 1) runBy = 'mixed';
  else if (runBySet.size === 1) runBy = [...runBySet][0];

  const socialPlanned = planned.size + clientAlertPlanned;
  // 1211：失败分「计划内」和「计划外」——done 已把计划名额填满时，多出来的失败
  // （示例企业D 38/38 + 1 条知乎 blocked）只是计划外尝试，不能把完成率拉回 37/38。
  const planFailed = Math.min(failed.length, Math.max(0, socialPlanned - done.length));
  const extraFailed = failed.length - planFailed;
  const social = {
    planned: socialPlanned || null,
    done: socialPlanned || done.length ? done.length : null,
    failed: planFailed,
    extraFailed,
    failedTotal: failed.length,
    missing: missing.length + clientShortfall,
    draft: draftOnly.length,
    noLink: noLink.length,
    batches: batchFiles,
    byPlatform: platformRunBy,
    clientBatches: cBatches.map((b) => ({ batch: b.batch, machine: b.machine, planned: b.planned, done: b.done, hasResult: b.hasResult, partial: b.partial }))
  };

  // ---- GEO 回填
  const manifest = sources.geoManifests.find((m) => m.enterprise === ent) || null;
  const geo = manifest
    ? { planned: manifest.target, backfilled: manifest.phase === 'backfilled' && manifest.backfill >= (manifest.target || 0) ? manifest.backfill : 0, phase: manifest.phase, file: manifest.file, frozen: manifest.frozen }
    : { planned: null, backfilled: 0, phase: null, file: null, frozen: false };

  // ---- 媒体订单
  // 订单安全记录是执行侧证据；当日「媒体发布映射/月度 GEO 媒体台账」是平台订单列表的交付正本。
  // 有映射表时以映射表为准，避免 orders/ 漏记把真实下单显示成 0（1209 实测：五家都被报 0/N）。
  const mapOrders = (sources.mediaMapOrders || []).filter((o) => o.enterprise === ent);
  // 示例企业E GEO 走独立后台（example_e_geo_publish.js），只记月度台账、不存在旧后台的 manifest；
  // 不能拿「没有 manifest」判它所有权断裂。日映射表（旧后台）仍要求 manifest 对得上。
  const mediaMapHasMonthly = mapOrders.some((o) => o.monthlyLedger);
  const entOrders = (mapOrders.length ? mapOrders : sources.orders.filter((o) => o.enterprise === ent));
  const accepted = entOrders.filter((o) => o.phase === 'accepted').length;
  const uncertain = entOrders.filter((o) => o.phase === 'uncertain').length;
  const rejected = entOrders.filter((o) => o.phase === 'rejected').length;
  const geoTracked = !!(manifest || entOrders.length);
  const geoPreEvidence = !geoTracked && typeof sources.geoEvidenceSince === 'string' && bounds.date < sources.geoEvidenceSince;
  const mediaPlanned = Number.isSafeInteger(sources.mediaTotals[ent]) && !geoPreEvidence ? sources.mediaTotals[ent] : (geoPreEvidence ? null : (Number.isSafeInteger(sources.mediaTotals[ent]) ? sources.mediaTotals[ent] : null));
  const media = { planned: mediaPlanned, accepted, uncertain, rejected, total: entOrders.length };

  // ---- 官网
  // 1209：官网官方报告改为按企业取。旧逻辑只认当天「最新一份」official_*，两家企业各发一批时
  // 后落盘的那份会把前一家顶掉（示例企业A 10/10 ↔ 示例企业F 4/4 只能活一个）。
  const officialForEnt = (sources.website.officialByEnterprise && sources.website.officialByEnterprise[ent])
    || (sources.website.official && sources.website.official.enterprise === ent ? sources.website.official : null);
  const site = {
    geo: sources.website.geo && sources.website.geo.enterprise === ent ? sources.website.geo : null,
    official: officialForEnt
  };
  const sitePlanned = (site.geo ? site.geo.total : 0) + (site.official ? site.official.total : 0);
  const sitePublished = (site.geo ? site.geo.published : 0) + (site.official ? site.official.ok : 0);
  const siteFailed = (site.geo ? site.geo.total - site.geo.published : 0) + (site.official ? site.official.fail : 0);
  const website = {
    planned: sitePlanned || null, published: sitePlanned ? sitePublished : null, failed: siteFailed,
    reports: [site.geo && rel(ctx.root, site.geo.report), site.official && rel(ctx.root, site.official.report)].filter(Boolean)
  };

  // ---- 顺企日班（1102 I5；1111 起 22:05 起哨）：目标/已发/剩余先算出来，summary 与异常都要用
  const sqSrc = ent === SHUNQI_ENTERPRISE ? sources.shunqi : null;
  let sq = null;
  if (sqSrc && sqSrc.error) sq = sqSrc;
  else if (sqSrc && sqSrc.target) {
    const merged = Object.assign({}, sources.progress || {});
    for (const cr of clientRows) Object.assign(merged, cr.progress || {});
    const sum = shunqiProgress.summarize(sqSrc.target, merged, bounds.date);
    sq = {
      planned: sum.planned, done: sum.done, remaining: sum.remaining,
      paused: sum.paused, accounts: sum.detail,
      status: sqSrc.status, note: sqSrc.note, at: sqSrc.at
    };
  }

  // ---- 交付物
  const results = docFor(sources.docs, ent, 'result');
  const linkDocs = docFor(sources.docs, ent, 'links');
  const mapDocs = docFor(sources.docs, ent, 'media-map');
  const inlineLinks = resultDocHasLinks(ctx.root, ent, sources.docs);
  const hasLinks = linkDocs.length > 0 || !!inlineLinks;
  const docs = {
    result: results.map((d) => rel(ctx.root, d.path)),
    links: linkDocs.map((d) => rel(ctx.root, d.path)),
    linksInline: inlineLinks ? rel(ctx.root, inlineLinks.path) : null,
    mediaMap: mapDocs.map((d) => rel(ctx.root, d.path))
  };

  // ---- 客户机实况
  const hbs = clientRows.map((c) => ({ machine: c.machine, system: c.heartbeats.system, user: c.heartbeats.user }));
  const hbAges = [];
  for (const h of hbs) for (const lane of ['system', 'user']) if (h[lane] && h[lane].ts) {
    const t = Date.parse(h[lane].ts);
    if (Number.isFinite(t)) hbAges.push({ machine: h.machine, lane, ageMin: Math.round((now - t) / 60000), wsVer: h[lane].wsVer, pendingDelivery: h[lane].pendingDelivery, uncertain: h[lane].uncertain, diskFreeGb: h[lane].diskFreeGb });
  }
  const target = sources.channelTarget ? sources.channelTarget.version : null;
  // 1207 口径：客户机**不追版本号**。版本不同不再是风险项；只看客户机回传的
  // rules-state.json（pull_rules 拉完自动写、wb_up 回传）里哪些通用规则文件不一致。
  // 一致＝同步完成；不一致就列出具体 rel，不再报「包落后几个版本」。
  for (const c of clientRows) {
    const rs = c.rulesState;
    if (!rs || typeof rs !== 'object') continue;
    const diffs = Array.isArray(rs.differing) ? rs.differing : [];
    const missing = Array.isArray(rs.missing) ? rs.missing : [];
    const conflicts = Array.isArray(rs.conflicts) ? rs.conflicts : [];
    const names = [
      ...diffs.map((x) => (x && x.rel) || String(x)),
      ...missing.map((x) => (x && x.rel) || String(x)),
      ...conflicts.map((x) => (x && x.rel) || String(x))
    ].filter(Boolean);
    if (!names.length) continue;
    // 1208：客户机规则差异属正常状态（客户机由用户远程控制、按各自实际发布情况实时调整），
    // 只做信息级留痕，不进「提醒/待处理」计数，也不影响当天状态判定。
    push('info', 'RULES_DRIFT',
      `${c.machine} 通用规则与公司机不一致（正常，可自行调整）：${names.slice(0, 8).join('、')}${names.length > 8 ? ` 等 ${names.length} 件` : ''}（一致即视为同步完成；不再看包版本号）`,
      { machine: c.machine, at: rs.at || null, files: names });
  }
  const receipts = clientRows.flatMap((c) => c.receipts.map((r) => ({ ...r, machine: c.machine })));
  const client = {
    machine, batches: social.clientBatches, heartbeats: hbAges, targetVersion: target,
    receipts: (() => {
      const bad = receipts.filter((r) => r.exit !== 0 || r.timedOut);
      const open = bad.filter((r) => !r.acked);
      return { total: receipts.length, failed: open.map((r) => `${r.machine}/${r.id}`), acked: bad.length - open.length };
    })(),
    pendingDelivery: hbAges.reduce((a, h) => a + h.pendingDelivery, 0),
    uncertain: hbAges.reduce((a, h) => a + h.uncertain, 0)
  };

  // 近 7 天还没了结的失败：跨天带病，列出来但不算进当天的判定。
  let carryover = [];
  try {
    carryover = feed.recentFailures(sources.weekEvents || [], sources.progress, { ent, limit: 200, historyLimit: 0 })
      .filter((r) => !r.recovered && Number(r.ts) >= now - 7 * DAY_MS && Number(r.ts) < bounds.start);
  } catch { carryover = []; }

  // ---- 日台账（1112 修：customer:'all' 不再兜底到每家企业——all 是公司机全局汇总）
  // 每家企业只匹配自己的台账，找不到就是 null；customer:'all' 走 collect() 里的全局 sourceError 一次。
  const logRow = sources.dailyLog.find((r) => r.customer === ent) || null;
  const globalLogRow = sources.dailyLog.find((r) => r.customer === 'all') || null;

  // ---- 异常判定（block＝要人处理；partial＝证据缺口；warn＝提醒，不改状态）
  if (!row) push('warn', 'NO_ONBOARDING', `${ent} 不在 publish-pipeline/customers/ 接入清单里（新客户记得登记，否则底账只能靠证据倒推承接方）`);
  if (planFailed) push('block', 'PUBLISH_FAILED', `${planFailed} 篇计划内终态是失败/待处理：${failed.slice(0, 5).map((f) => `${f.key}(${f.status})`).join('、')}${failed.length > 5 ? ' …' : ''}`, failed.slice(0, 20));
  if (extraFailed) push('info', 'PUBLISH_EXTRA_FAILED', `${extraFailed} 篇计划外尝试失败（不占计划名额，不影响完成率）：${failed.slice(0, 5).map((f) => `${f.key}(${f.status})`).join('、')}${failed.length > 5 ? ' …' : ''}`, failed.slice(0, 20));
  if (clientItemShortfall > 0) {
    const itemPlanned = clientDone + clientItemFailed + clientItemShortfall;
    push('partial', 'CLIENT_PROGRESS_SHORT',
      `客户机单平台批次计划 ${itemPlanned} 篇，逐条证据只有 ${clientDone} 篇完成${clientItemFailed ? `、${clientItemFailed} 篇失败` : ''}：告警里的完成数是自报，缺 ${clientItemShortfall} 篇`,
      { planned: itemPlanned, done: clientDone, failed: clientItemFailed, shortfall: clientItemShortfall });
  }
  // 1102 I5：顺企班的缺口必须自己出声。它与 social 是两套计数（按账号×目标），
  // 不并进 social 免得同一篇算两次；但状态要算进当天，否则「310 目标只发 149」仍是 complete。
  if (sq && sq.error) {
    push('warn', 'SHUNQI_SOURCE_MISSING', '顺企目标表/progress 读不到，当天顺企班无从判断：' + sq.error);
  } else if (sq && sq.planned > 0) {
    if (sq.remaining > 0) {
      push('partial', 'SHUNQI_SHORT',
        `顺企日班：${sq.done}/${sq.planned}，还剩 ${sq.remaining} 篇（台账 status=${sq.status || '无记录'}${sq.at ? ' @' + sq.at : ''}；暂停账号 ${(sq.paused || []).join('、') || '无'} 不计）`);
    }
    if (sq.status === 'complete' && sq.remaining > 0) {
      push('warn', 'SHUNQI_LEDGER_MISMATCH',
        `顺企台账写 complete，但按目标还差 ${sq.remaining} 篇——以计数为准（1102 那次就是误记 complete 把整班锁死）`);
    }
    if (sq.remaining === 0 && sq.status === 'partial') {
      push('warn', 'SHUNQI_LEDGER_MISMATCH', '顺企台账写 partial，但按目标已发满——记账口径该对齐了');
    }
  }
  if (missing.length) push('partial', 'NOT_EXECUTED', `${missing.length} 篇在批次里但当日没有任何执行记录：${missing.slice(0, 5).map((m) => m.key).join('、')}${missing.length > 5 ? ' …' : ''}`, missing.slice(0, 20));
  if (noLink.length) push('partial', 'NO_PUBLIC_LINK', `${noLink.length} 篇标记成功却没有对外链接（非草稿、非无单篇链平台）：${noLink.slice(0, 5).join('、')}`, noLink.slice(0, 20));
  if (draftOnly.length) push('info', 'DRAFT_PENDING', `${draftOnly.length} 篇已进草稿箱，按完成计；群发为人工动作（如需公开链接，群发后补登）`, draftOnly);

  if (manifest && geo.backfilled < (manifest.target || 0)) {
    push('block', 'GEO_NOT_BACKFILLED', `GEO 回填未完成：phase=${manifest.phase}，target=${manifest.target}，回填证据 ${manifest.backfill} 篇`);
  }
  if (geoPreEvidence) push('warn', 'GEO_NO_EVIDENCE_YET', `GEO 回填/媒体渠道在 ${bounds.date} 还没有留痕（最早留痕 ${sources.geoEvidenceSince}）——当天无从判断，不计缺口`);
  if (!manifest && entOrders.length && !mediaMapHasMonthly) push('partial', 'GEO_MANIFEST_MISSING', `有 ${entOrders.length} 条媒体单却读不到当日 GEO 批次 manifest（所有权证据断了）`);
  if (uncertain) push('block', 'MEDIA_UNCERTAIN', `${uncertain} 单媒体订单状态不确定（已扣费与否未知），按红线不得重投，需人工到后台核对`);
  if (rejected) push('block', 'MEDIA_REJECTED', `${rejected} 单媒体订单被拒，需人工核对是否换媒体重下单`);
  if (mediaPlanned != null && accepted < mediaPlanned && !uncertain && !rejected) {
    push('partial', 'MEDIA_SHORT', `媒体单 ${accepted}/${mediaPlanned}（配额正本 media-plan.json）`);
  }
  if (sitePlanned && sitePublished < sitePlanned) push('block', 'WEBSITE_SHORT', `官网发文 ${sitePublished}/${sitePlanned}（报告 ${website.reports.join('、') || '缺'}）`);

  for (const b of cBatches) {
    if (b.done >= b.planned) continue;
    const why = liveAuth.find((a) => a.batch === b.batch || (a.platform && b.batch.endsWith(`-${a.platform === 'shunqi' ? 'sq' : 'sh'}`)));
    if (why || b.partial) push('block', 'CLIENT_BATCH_SHORT', `客户机 ${b.machine} 批次 ${b.batch} 只完成 ${b.done}/${b.planned}${why ? `：${why.note.slice(0, 120)}` : ''}`, { batch: b, auth: why || null });
    else if (!b.hasResult) push(isToday && hbAges.some((h) => h.ageMin < 30) ? 'warn' : 'block', 'CLIENT_NO_RESULT', `客户机 ${b.machine} 批次 ${b.batch} 计划 ${b.planned} 篇，当日没有收尾行（可能仍在跑，也可能中断）`);
  }
  for (const a of liveAuth.filter((x) => !x.batch)) push('block', 'CLIENT_NEEDS_AUTH', `客户机 ${a.machine} ${a.platform || ''} 需要人工重新登录：${a.note.slice(0, 160)}`);
  if (client.uncertain) push('block', 'CLIENT_RECEIPT_UNCERTAIN', `客户机有 ${client.uncertain} 条回执状态不确定（命令结果未知），先查 ${machine} 的 inbox-outbox`);
  if (runBy === 'client' && !clientRows.some((c) => c.hasEvidence)) push('partial', 'CLIENT_EVIDENCE_MISSING', `接入清单写 ${ent} 由客户机 ${machine || '?'} 承接，但通道目录里没有任何回执/告警/心跳`);
  if (isToday && clientRows.length) {
    if (!hbAges.length) push('warn', 'CLIENT_NO_HEARTBEAT', `客户机 ${clientRows.map((c) => c.machine).join('、')} 今天没有心跳上行`);
    else for (const h of hbAges.filter((x) => x.ageMin > 30)) push('warn', 'CLIENT_HEARTBEAT_STALE', `${h.machine} ${h.lane}道心跳已 ${h.ageMin} 分钟未更新（轮询器可能停了）`);
  }
  if (client.receipts.failed.length) push('warn', 'CLIENT_RECEIPT_FAILED', `${client.receipts.failed.length} 条运维命令回执非 0：${client.receipts.failed.slice(0, 5).join('、')}`, client.receipts.failed.slice(0, 20));

  const hasAnyEvidence = done.length > 0 || geo.backfilled > 0 || accepted > 0 || sitePublished > 0 || docs.result.length || docs.links.length || docs.mediaMap.length;
  const hasPlan = socialPlanned > 0 || (geo.planned || 0) > 0 || (mediaPlanned || 0) > 0 || sitePlanned > 0;
  if (hasPlan || hasAnyEvidence) {
    if (!docs.result.length && !docs.links.length && !docs.mediaMap.length) {
      push('partial', 'NO_DELIVERY_DOC', '当日没有每日发布结果/链接汇总表/媒体发布映射任何一件交付物');
    } else if ((socialPlanned > 0 || sitePlanned > 0) && !hasLinks) {
      push('partial', 'NO_LINK_TABLE', '有对外发布动作却找不到链接汇总表（独立文件或结果文档内联都算），收尾规则未落实');
    }
  }
  if (carryover.length) push('warn', 'CARRYOVER_FAILURE', `近 7 天还有 ${carryover.length} 篇未了结的失败（不算当天的账，但别让它过夜）：${carryover.slice(0, 5).map((r) => `${r.key}(${r.status})`).join('、')}`, carryover.slice(0, 20));
  // 1209：公司机日台账现行只写 customer='all' 一行；没有企业行不等于“没台账”。
  // 全局行由 build() 统一放进 sourceErrors（partial 在页头提示），这里不再给每家重复报 NO_DAILY_LOG。
  if (!logRow && !globalLogRow) push('warn', 'NO_DAILY_LOG', 'daily-run-log.json 里没有当天记录（谁承接的、跑没跑完就少一处对账）');
  else if (logRow && logRow.status === 'partial') push('partial', 'DAILY_LOG_PARTIAL', `日台账当天是 partial：${String(logRow.note).slice(0, 160)}`);
  if (!hasPlan && !hasAnyEvidence) {
    const a = { severity: 'warn', code: 'NO_EVIDENCE', message: '当天没有任何计划与执行证据（无法判定，别当成已完成）', evidence: null };
    anomalies.push(a);
  }

  // 跳过日台账（publish-pipeline/skip-days.json）命中且当天零证据 ⇒ 是「计划就是不做」，不是缺口。
  // 判据不另抄一份：scope 与日期都由 skip_days.hitsFor 判（旧短名不猜指哪家，只报未映射）。
  const hits = sources.skipHits || [];
  const skipHit = hits.find((h) => h.scope === 'all' || h.scope === ent) || null;
  const unmapped = hits.filter((h) => skipDays.LEGACY_SCOPES.includes(h.scope));
  const SUPPRESS_ON_SKIP = new Set(['NOT_EXECUTED', 'MEDIA_SHORT', 'NO_DELIVERY_DOC', 'NO_LINK_TABLE',
    'GEO_MANIFEST_MISSING', 'CLIENT_EVIDENCE_MISSING', 'DAILY_LOG_PARTIAL', 'NO_EVIDENCE']);
  let list = dedupeAnomalies(anomalies);
  let status = 'complete';
  if (skipHit && !hasAnyEvidence) {
    list = list.filter((a) => !SUPPRESS_ON_SKIP.has(a.code));
    list.unshift({ severity: 'skipped', code: 'DAY_SKIPPED', evidence: skipHit,
      message: `当天按跳过日台账停摆（scope=${skipHit.scope}）：${String(skipHit.reason || '未写原因').slice(0, 160)}` });
    status = 'skipped';
  } else if (skipHit) {
    list.push({ severity: 'warn', code: 'SKIP_BUT_WORKED', evidence: skipHit,
      message: `跳过日台账写着停摆（scope=${skipHit.scope}），当天却有执行证据——台账没删干净或有人手工跑了` });
  }
  for (const h of unmapped) list.push({ severity: 'warn', code: 'SKIP_SCOPE_UNMAPPED', evidence: h,
    message: `跳过日台账里的 scope=${h.scope} 是旧短名，底账不猜它指哪家（要参与判停摆请把 scope 改成企业全名）` });
  // ---- 1112：外部机改由 OpenChamber 远程实例受控 ⇒ 回传类证据不再参与当天判定。
  // 下面这些码全部以「外部机回传的告警行 / 裸仓 progress / 心跳 / 回执 / 交付物」为前提；
  // 1110 起那批证据已停更，继续判会恒真：CLIENT_* 天天报、NO_EVIDENCE 把「本机留存」写成「没干活」、
  // SHUNQI_* 按停在 1110 的裸仓算剩余 ⇒ 页面永远红。名单外机器一条不压（fail-closed 见 remote-instances.js）。
  const SUPPRESS_ON_REMOTE = new Set([
    'CLIENT_PROGRESS_SHORT', 'CLIENT_BATCH_SHORT', 'CLIENT_NO_RESULT', 'CLIENT_NEEDS_AUTH',
    'CLIENT_RECEIPT_UNCERTAIN', 'CLIENT_EVIDENCE_MISSING', 'CLIENT_NO_HEARTBEAT',
    'CLIENT_HEARTBEAT_STALE', 'CLIENT_RECEIPT_FAILED',
    'NO_EVIDENCE', 'SHUNQI_SHORT', 'SHUNQI_LEDGER_MISMATCH', 'NO_DELIVERY_DOC', 'NO_LINK_TABLE'
  ]);
  if (remoteControlled) {
    const suppressed = list.filter((a) => SUPPRESS_ON_REMOTE.has(a.code)).map((a) => a.code);
    list = list.filter((a) => !SUPPRESS_ON_REMOTE.has(a.code));
    const inst = (remote.instances || []).find((x) => String(x.machine).toLowerCase() === String(machine || '').toLowerCase());
    list.unshift({
      severity: 'warn', code: 'REMOTE_INSTANCE_CONTROL',
      evidence: { machine, instance: inst ? inst.label : null, relay: (remote.relay || {}).url || null, suppressed },
      message: `${ent} 的发布批次由 ${inst ? inst.label : (machine || '外部机')} 上的 OpenChamber 远程实例承接：公司机不再接收回传状态，本区只判公司机侧证据；批次与交付物状态请到远程实例核验${suppressed.length ? `（已停 ${suppressed.length} 条回传类告警）` : ''}`
    });
  }
  // 1209：LOG_OPTIMISTIC 必须在远程实例抑制之后再判。否则被 SUPPRESS_ON_REMOTE 压掉的
  // CLIENT_EVIDENCE_MISSING / SHUNQI_SHORT 等旧回传缺口会先触发本告警，留下「日台账 complete
  // 但底账有缺口」的假红（示例企业A 12-09 补记客户行时实测）。
  if (logRow && logRow.status === 'complete' && list.some((a) => a.severity === 'block' || a.severity === 'partial')) {
    list.push({ severity: 'warn', code: 'LOG_OPTIMISTIC', message: '日台账写 complete，但底账查到阻塞/缺口——以底账为准，日台账的 note 不作验收依据', evidence: null });
  }
  const blocking = list.filter((a) => a.severity === 'block');
  const partials = list.filter((a) => a.severity === 'partial');
  if (status !== 'skipped') {
    // 1112：远程实例承接的机器当天没有公司机侧计划/证据＝「需到远程实例核验」，不是「没干活」。
    if (remoteControlled && !hasPlan && !hasAnyEvidence) status = 'remote';
    else if (!hasPlan && !hasAnyEvidence) status = 'not-started';
    else if (blocking.length) status = 'blocked';
    else if (partials.length) status = 'partial';
  }

  return {
    enterprise: ent, socialRunBy: runBy, machine,
    control: { mode: controlMode, instance: (remote.instances || []).find((x) => String(x.machine).toLowerCase() === String(machine || '').toLowerCase()) || null },
    status,
    summary: {
      social: { planned: social.planned, done: social.done, failed: social.failed, extraFailed: social.extraFailed, failedTotal: social.failedTotal, missing: social.missing, draft: social.draft, noLink: social.noLink, byPlatform: social.byPlatform },
      geo: { planned: geo.planned, backfilled: geo.backfilled, phase: geo.phase, manifest: geo.file },
      media: { planned: media.planned, accepted: media.accepted, uncertain: media.uncertain, rejected: media.rejected },
      website: { planned: website.planned, published: website.published, failed: website.failed, reports: website.reports },
      docs: { result: docs.result, links: docs.links, linksInline: docs.linksInline, mediaMap: docs.mediaMap },
      // 1102 I5：顺企班只属于目标表那家客户；读不到就是数据源问题（warn），不是「今天没发」
      shunqi: sq,
      client: { machine: client.machine, batches: client.batches, heartbeats: client.heartbeats, receipts: client.receipts, pendingDelivery: client.pendingDelivery, targetVersion: client.targetVersion }
    },
    items: { missing: missing.slice(0, 50), failed: failed.slice(0, 50), noLink: noLink.slice(0, 50), draft: draftOnly.slice(0, 50), unplanned: unplanned.slice(0, 50) },
    carryover: carryover.slice(0, 20).map((r) => ({ key: r.key, status: r.status, ts: r.ts, err: String(r.err || '').slice(0, 120) })),
    dailyLog: logRow,
    anomalies: list,
    blocking: blocking.length, partials: partials.length,
    // info 是留痕级（如客户机规则差异），不计入「提醒/待处理」；skipped 仍按提醒计。
    warnings: list.filter((a) => a.severity !== 'block' && a.severity !== 'partial' && a.severity !== 'info').length
  };
}

// 把主企业与账号位的 buildCustomer 结果合成一行；account 字段保留明细，summary 求和。
function mergeRows(base, rows) {
  const out = JSON.parse(JSON.stringify(base));
  const sumSections = ['social', 'geo', 'media', 'website'];
  for (const sec of sumSections) {
    for (const k of Object.keys((out.summary[sec] || {}))) {
      if (typeof out.summary[sec][k] !== 'number') continue;
      for (const r of rows) out.summary[sec][k] += Number((r.summary[sec] || {})[k] || 0);
    }
  }
  for (const k of ['result', 'links', 'mediaMap']) {
    const set = new Set(out.summary.docs[k] || []);
    for (const r of rows) for (const x of ((r.summary.docs || {})[k] || [])) set.add(x);
    out.summary.docs[k] = [...set];
  }
  // 1102：linksInline 是**标量路径**（链接表内联在结果文档里），不是数组。
  // 旧实现把它塞进上面的数组循环，new Set(字符串) 按字符拆开，产出 "产,物,库,..."。
  out.summary.docs.linksInline = [out.summary.docs.linksInline]
    .concat(rows.map((r) => (r.summary.docs || {}).linksInline))
    .find((x) => typeof x === 'string' && x) || null;
  const accounts = [{ enterprise: base.enterprise, status: base.status, social: base.summary.social, anomalies: (base.anomalies || []).length }];
  const anomalies = (base.anomalies || []).slice();
  const carry = (base.carryover || []).slice();
  // 账号位不是独立客户：它没排班时不该冒出「NO_EVIDENCE / 不在接入清单 / 没日台账」三条噪音。
  // 真正的账号级问题（NEEDS_AUTH / PUBLISH_FAILED / 有计划未执行）照常保留并带 account 字段。
  // 交付物（每日发布结果/链接汇总/媒体映射）也是**客户级**的：账号位没有独立交付面，
  // 主企业行已经报过一次，账号位再报就是同一件事说两遍（1127 实测：链接表已识别，示例企业A1/示例企业A3 仍各报一条）。
  // 真正的账号级问题（NEEDS_AUTH / PUBLISH_FAILED / 有计划未执行）照常保留并带 account 字段。
  const DROP_FOR_MEMBER = new Set(['NO_EVIDENCE', 'NO_ONBOARDING', 'NO_DAILY_LOG', 'NO_DELIVERY_DOC']);
  for (const r of rows) {
    for (const key of Object.keys(out.items || {})) {
      out.items[key] = out.items[key].concat((r.items[key] || []).map((it) => ({ ...it, account: r.enterprise })));
    }
    for (const a of (r.anomalies || [])) {
      if (DROP_FOR_MEMBER.has(a.code)) continue;
      anomalies.push({ ...a, account: r.enterprise });
    }
    for (const c of (r.carryover || [])) carry.push(c);
    accounts.push({ enterprise: r.enterprise, status: r.status, social: r.summary.social, anomalies: (r.anomalies || []).length });
  }
  out.accounts = accounts;
  out.anomalies = anomalies;
  out.carryover = carry;
  const blocking = anomalies.filter((a) => a.severity === 'block').length;
  const partials = anomalies.filter((a) => a.severity === 'partial').length;
  out.blocking = blocking;
  out.partials = partials;
  out.warnings = anomalies.filter((a) => a.severity !== 'block' && a.severity !== 'partial' && a.severity !== 'info').length;
  const anyEvidence = [base].concat(rows).some((r) => r.status !== 'not-started' && r.status !== 'skipped' && r.status !== 'remote');
  out.status = blocking ? 'blocked' : partials ? 'partial' : anyEvidence ? 'complete' : base.status;
  return out;
}

function buildFamily(ent, ctx) {
  const base = buildCustomer({ ent, ...ctx });
  const members = alias.membersOf(ent);
  if (!members.length) return base;
  const rows = members.map((m) => buildCustomer({ ent: m, ...ctx }));
  return mergeRows(base, rows);
}

function build(opts) {
  const o = opts || {};
  const root = o.root ? path.resolve(o.root) : WS_ROOT;
  const date = o.date || todayLocal();
  const bounds = o.bounds || dayBounds(date);
  const now = o.now || Date.now();
  const sources = o.sources;
  const isToday = bounds.date === todayLocal();
  let ents = customerSet(sources);
  if (!ents.length && sources.onboarding.rows.length) ents = sources.onboarding.rows.map((r) => r.enterprise);
  if (o.entFilter) ents = ents.filter((e) => e === alias.canonicalOf(o.entFilter));
  const remote = o.remote || (sources && sources.remote) || { mode: 'legacy-return', machines: [], instances: [], relay: {} };
  const customers = ents.map((ent) => buildFamily(ent, { sources, bounds, now, isToday, root, remote }));
  const totals = {
    customers: customers.length,
    complete: customers.filter((c) => c.status === 'complete').length,
    partial: customers.filter((c) => c.status === 'partial').length,
    blocked: customers.filter((c) => c.status === 'blocked').length,
    notStarted: customers.filter((c) => c.status === 'not-started').length,
    skipped: customers.filter((c) => c.status === 'skipped').length,
    remote: customers.filter((c) => c.status === 'remote').length,
    warnings: customers.reduce((a, c) => a + c.warnings, 0)
  };
  const globalDocs = sources.docs.filter((d) => d.category === 'client-board').map((d) => rel(root, d.path));
  // 1112：customer:'all' 的日台账是公司机全局汇总，不当每家企业的 per-enterprise 台账
  // 但 partial 必须出声——作为 sourceError 一次性，在页头 banner 里展示
  const allRow = sources.dailyLog.find((r) => r.customer === 'all') || null;
  const globalSrcErrors = [...(sources.sourceErrors || [])];
  if (allRow && allRow.status === 'partial') {
    globalSrcErrors.push(`日台账全局是 partial：${String(allRow.note || '').slice(0, 160)}`);
  }
  return {
    schema: SCHEMA, date: bounds.date, generatedAt: new Date(now).toISOString(),
    isToday, totals, customers, remote,
    onboardingErrors: sources.onboarding.errors || [],
    sourceErrors: [...new Set(globalSrcErrors)],
    globalDocs
  };
}

function collect(opts = {}) {
  const o = opts || {};
  const root = o.root ? path.resolve(o.root) : WS_ROOT;
  const date = o.date || todayLocal();
  const bounds = dayBounds(date);
  const now = o.now || Date.now();
  const opsRoot = o.opsRoot ? path.resolve(o.opsRoot) : (process.env.WB_OPS_ROOT || DEFAULT_OPS_ROOT);
  const shareRoot = o.shareRoot ? path.resolve(o.shareRoot) : undefined;   // 1102 文档承诺的覆盖口，之前没透传
  // 1112：只有 collect()（生产入口：9876 /api/delivery 的 worker、delivery_report.js、weekly_report.js）
  // 注入远程实例策略；直接喂 sources 的夹具不注入，避免把真机策略混进假数据。
  const remote = o.remote !== undefined ? o.remote : (o.sources ? (o.sources.remote || null) : remoteInstances.summarize());
  const sources = o.sources || loadSources({ root, bounds, now, opsRoot, shareRoot, remote });
  return build({ root, date, bounds, now, sources, remote, entFilter: o.ent || null });
}

// ------------------------------------------------------------------ 呈现
function cell(v, planned) {
  if (planned == null) return '—';
  return `${v}/${planned}`;
}

function statusText(c) {
  return { complete: '✅ 完成', partial: '⚠ 待补', blocked: '⛔ 阻塞', skipped: '⏸ 跳过日',
    'not-started': '— 无记录', remote: '🌐 远程实例' }[c.status] || c.status;
}

function renderText(report) {
  const L = [];
  L.push(`交付底账 ${report.date}（生成 ${localStamp(Date.parse(report.generatedAt))}，本地时刻）`);
  L.push(`客户 ${report.totals.customers}：完成 ${report.totals.complete} · 待补 ${report.totals.partial} · 阻塞 ${report.totals.blocked} · 远程实例 ${report.totals.remote || 0} · 无记录 ${report.totals.notStarted} · 提醒 ${report.totals.warnings}`);
  if (report.remote && report.remote.mode === remoteInstances.CONTROL_MODE) {
    L.push(`口径（1112）：外部机不再回传发布批次状态，改由公司机 OpenChamber 经 ${report.remote.relay.url || 'relay'} 控制远程实例；远程实例承接的客户只判公司机侧证据。`);
  }
  L.push('');
  L.push([padDisp('客户', 16), padDisp('平台发布', 11), padDisp('GEO回填', 9), padDisp('官网', 11), padDisp('媒体', 11), padDisp('交付物', 19), '状态'].join(' '));
  for (const c of report.customers) {
    const s = c.summary;
    const docs = [s.docs.result.length ? '结果' : '', (s.docs.links.length || s.docs.linksInline) ? '链接' : '', s.docs.mediaMap.length ? '映射' : ''].filter(Boolean).join('+') || '—';
    L.push([
      padDisp(c.enterprise, 16),
      padDisp(cell(s.social.done, s.social.planned), 11),
      padDisp(cell(s.geo.backfilled, s.geo.planned), 9),
      padDisp(cell(s.website.published, s.website.planned), 11),
      padDisp(cell(s.media.accepted, s.media.planned), 11),
      padDisp(docs, 19),
      statusText(c) + (s.social.failed ? ` 失败${s.social.failed}` : '') + (s.social.missing ? ` 未跑${s.social.missing}` : '')
    ].join(' '));
  }
  for (const c of report.customers) {
    if (!c.anomalies.length) continue;
    L.push('');
    L.push(`${c.enterprise}（${c.socialRunBy === 'client' ? `客户机 ${c.machine || '?'}` : c.socialRunBy === 'mixed' ? `公司机＋客户机 ${c.machine || '?'}（按平台）` : '公司机'}）`);
    for (const a of c.anomalies) L.push(`  ${a.severity === 'block' ? '⛔' : a.severity === 'partial' ? '⚠' : 'ℹ'} [${a.code}] ${a.message}`);
  }
  if (report.sourceErrors.length) { L.push(''); L.push('数据源问题：'); for (const e of report.sourceErrors) L.push('  ! ' + e); }
  if (report.onboardingErrors.length) { L.push(''); L.push('接入清单问题：'); for (const e of report.onboardingErrors) L.push('  ! ' + e); }
  return L.join('\n');
}

function renderMarkdown(report) {
  const L = [];
  L.push(`# 交付索引 ${report.date}`);
  L.push('');
  L.push(`> 生成＝\`publish-pipeline/scripts/delivery_report.js\`（只读聚合，不改任何业务文件）· 生成时刻 ${localStamp(Date.parse(report.generatedAt))}（本地）`);
  L.push(`> 口径（1112）：外部机不再回传发布批次状态，改由公司机 OpenChamber 经服务器 relay 控制外部机远程实例；名单内客户的批次/交付物状态在实例侧核验，公司机只判公司机侧证据。`);
  L.push(`> 计划＝本地批次文件 + GEO manifest + 官网报告 + media-plan 配额；执行＝progress.json ∪ 发布事件流；核验＝对外链接在档 + GEO 回填证据 + 媒体 taskId；交付＝当日产物文档。`);
  L.push(`> **访客可见性复验不在这里做**（要开浏览器），链接是否真能打开看各家「每日发布结果」文档里的复验段。`);
  L.push('');
  L.push(`## 汇总`);
  L.push('');
  L.push(`客户 ${report.totals.customers} · 完成 ${report.totals.complete} · 待补 ${report.totals.partial} · 阻塞 ${report.totals.blocked} · 无记录 ${report.totals.notStarted} · 提醒 ${report.totals.warnings}`);
  L.push('');
  L.push('| 客户 | 承接 | 平台发布 | GEO回填 | 官网 | 媒体 | 交付物 | 状态 |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const c of report.customers) {
    const s = c.summary;
    const docs = [s.docs.result.length ? '结果' : '', (s.docs.links.length || s.docs.linksInline) ? '链接' : '', s.docs.mediaMap.length ? '映射' : ''].filter(Boolean).join('·') || '—';
    L.push(`| ${c.enterprise} | ${c.socialRunBy === 'client' ? `客户机 ${c.machine || '?'}` : c.socialRunBy === 'mixed' ? `公司机＋客户机 ${c.machine || '?'}（按平台）` : '公司机'} | ${cell(s.social.done, s.social.planned)} | ${cell(s.geo.backfilled, s.geo.planned)} | ${cell(s.website.published, s.website.planned)} | ${cell(s.media.accepted, s.media.planned)} | ${docs} | ${statusText(c)} |`);
  }
  for (const c of report.customers) {
    const s = c.summary;
    L.push('');
    L.push(`## ${c.enterprise}`);
    L.push('');
    L.push(`- **状态**：${statusText(c)}（阻塞 ${c.blocking} · 缺口 ${c.partials} · 提醒 ${c.warnings}）`);
    if (s.social.planned != null) {
      L.push(`- **平台发布**：${s.social.done}/${s.social.planned}（失败 ${s.social.failed}、未跑 ${s.social.missing}、草稿 ${s.social.draft}（按完成计，待群发）、缺链 ${s.social.noLink}）`);
      if (s.client.batches.length) L.push(`  - 客户机批次：${s.client.batches.map((b) => `${b.batch} ${b.done}/${b.planned}${b.hasResult ? '' : '（无收尾行）'}`).join('；')}`);
      if (c.items.missing.length) L.push(`  - 未跑的篇目：${c.items.missing.slice(0, 10).map((m) => m.key).join('、')}${c.items.missing.length > 10 ? ' …' : ''}`);
      if (c.items.failed.length) L.push(`  - 失败/待处理：${c.items.failed.slice(0, 10).map((f) => `${f.key}=${f.status}`).join('、')}`);
    }
    if (s.shunqi) {
      L.push(`- **顺企日班**：${s.shunqi.done}/${s.shunqi.planned}（剩 ${s.shunqi.remaining}；台账 status=${s.shunqi.status || '无记录'}${s.shunqi.at ? ` @${s.shunqi.at}` : ''}；暂停账号 ${(s.shunqi.paused || []).join('、') || '无'} 不计）`);
    }
    if (s.geo.planned != null) L.push(`- **GEO 后台回填**：${s.geo.backfilled}/${s.geo.planned}（phase=${s.geo.phase}，manifest \`${s.geo.manifest}\`）`);
    if (s.website.planned != null) L.push(`- **官网**：${s.website.published}/${s.website.planned}（报告 ${s.website.reports.map((r) => `\`${r}\``).join('、') || '—'}）`);
    if (s.media.planned != null || s.media.accepted) L.push(`- **GEO 媒体**：受理 ${s.media.accepted}${s.media.planned != null ? `/${s.media.planned}` : ''}（不确定 ${s.media.uncertain}、被拒 ${s.media.rejected}）`);
    const linkTxt = s.docs.links.length ? `链接表 ${s.docs.links.map((p) => `\`${p}\``).join('、')}`
      : (s.docs.linksInline ? `链接表 内联于结果文档 \`${s.docs.linksInline}\`` : '链接表 —');
    L.push(`- **交付物**：${s.docs.result.length ? `结果 ${s.docs.result.map((p) => `\`${p}\``).join('、')}` : '结果 —'}；${linkTxt}；${s.docs.mediaMap.length ? `媒体映射 ${s.docs.mediaMap.map((p) => `\`${p}\``).join('、')}` : '媒体映射 —'}`);
    if (s.client.heartbeats.length) L.push(`- **通道心跳（1112 起不作发布状态判据）**：${s.client.heartbeats.map((h) => `${h.machine}/${h.lane} ${h.ageMin}分前 wsVer=${h.wsVer || '-'} 待传回执 ${h.pendingDelivery}`).join('；')}`);
    if (c.dailyLog) L.push(`- **日台账**：${c.dailyLog.customer} ${c.dailyLog.status}（${c.dailyLog.at}）— ${String(c.dailyLog.note).slice(0, 200)}`);
    if (c.anomalies.length) {
      L.push(`- **异常**：`);
      for (const a of c.anomalies) L.push(`  - ${a.severity === 'block' ? '⛔ 阻塞' : a.severity === 'partial' ? '⚠ 缺口' : a.severity === 'skipped' ? '⏸ 停摆' : a.severity === 'info' ? 'ℹ 信息' : 'ℹ 提醒'} \`${a.code}\` ${a.message}`);
    } else {
      L.push(`- **异常**：无`);
    }
  }
  if (report.globalDocs.length) {
    L.push('');
    L.push('## 其他当日产物');
    L.push('');
    for (const p of report.globalDocs) L.push(`- \`${p}\``);
  }
  if (report.sourceErrors.length || report.onboardingErrors.length) {
    L.push('');
    L.push('## 数据源问题');
    L.push('');
    for (const e of [...report.sourceErrors, ...report.onboardingErrors]) L.push(`- ! ${e}`);
    L.push('');
    L.push('> 底账宁可报「读不到」也不把「读不到」写成「没干活」——上面每一条都要先修数据源再重跑。');
  }
  return L.join('\n') + '\n';
}

module.exports = {
  SCHEMA, DEFAULT_OPS_ROOT, NO_PUBLIC_URL, FAIL_STATUS, dispWidth, padDisp, localStamp,
  dayBounds, todayLocal, inferDateFromName, sanitizeUrl, parseProgressKey, docCategory,
  loadDocs, mediaOrdersFromDocs, parseClientAlerts, loadSources, scanGeoEvidenceSince, build, collect, renderText, renderMarkdown,
  mergeRows   // 1102：仅供 test-delivery-ledger.js 钉 linksInline 标量合并（账号位合并不走 build 的公开入口）
};