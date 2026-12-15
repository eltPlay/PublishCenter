'use strict';
/**
 * 配图匹配器（1028）——把「图与文章相关」从文字规则变成机器判据。
 *
 * 为什么要有（1028 实测）：
 *   ① index.js 的自动配图是 Math.random()，md2batch 只校验「文件存在」；
 *   ② 1028 当天 30 篇里有一篇用了 `示例企业D配图25`——标签表写明「左下角疑似二维码，banned=true」；
 *   ③ 1009 已出现过「讲医美机电、家装工装差别，配图却是企业展厅现场照」。
 *   规则写在任务书里没人执行 = 静默失效；本模块是选图/校验的唯一算法实现。
 *
 * 数据源（唯一正本）：企业配图/<企业>/配图标签.json
 *   images: { "<文件名>": { tags: string[], brand_visible: bool, banned: bool, note: string } }
 *   _synonyms（可选）: { "文章里的词": ["标签词", ...] } —— 解决「洁净车间」这类主题词在
 *     tags 里没有原词、但语义对应「厂房/工业空间/工序」的情况。
 *
 * 通用词（GENERIC_TAGS）只用来排序、不算「主题命中」：
 *   否则标题里一句「动线」就会让展厅现场照被判定为与「宠物医院动线」相关。
 *   零交集判据只看主题分（topicScore）。
 *
 * 调用方：
 *   · publish-pipeline/scripts/pick-images.js（CLI，供成批前置检与人工试跑）
 *   · publish-pipeline/index.js（item 缺 cover/images 时的兜底选图）
 *   · md2batch.py 的 check_images_topic() 是同一判据的 Python 镜像（banned / 零交集 /
 *     同批超用）；改这里的三条判据要同批改那边，回归见 scripts/test-image-match.js。
 *
 * 平台规则：零带名平台（zhihu / toutiao）不可选 brand_visible=true 的图；另外读配图标签.json 的「平台配图限制」
 *   （1117 起 sohu＝示例企业D线禁案例 banner/现场照/带企业名图），pick/check/batchReuse/spreadBatch 同口径；
 *   名单变更正本＝规范/各平台写法规范.md「AI 标识与带名口径」，这里只是常量镜像。
 *
 * 业态白名单与跨业态硬门（1105 立 · 同日下午升业态桶）：SECTOR_BUCKETS 是「这张图拍的是哪种
 *   场所」的**同义分组**——组内词互为近义（口腔/牙科/诊所、教培/培训/教室），图文各算「命中了
 *   哪些桶」，都非空且无共同桶 → CROSS_SECTOR 判负（check）并在 pick/spreadBatch 里直接排除。
 *   为什么用桶不用平铺词表：平铺表靠「两边词都在表里」才不漏判，同义词一边缺词就误判
 *   （教培文配培训教室图被冤杀）；桶把同义业态并一组，组内任一词命中即同业态。
 *   与 GENERIC_TAGS 互不从属（商业空间/办公空间对打分是通用词、对业态判据是业态词）。
 *   为什么图片内容说了算、不看「专属/示意可跨」的旧口径：1105 用户两张截图
 *   （机器人产品展厅配口腔诊疗室、医美消防预算配商业中庭）都是 AI 专属图跨业态——
 *   访客按画面理解，一张牙科诊室照片放在展厅文章里就是图文不匹配。
 * 零命中不放图（1106 用户定）：全库零主题命中 ⇒ pick 返回空、spreadBatch/rebuild 不用
 *   不相关图凑数——「优先图文匹配；无匹配先 AI 生成补图；生成不了就裸发不上传」。
 */
const fs = require('fs');
const path = require('path');
const policy = require('./image-policy');

const WS_ROOT = path.resolve(__dirname, '..', '..');
const IMG_ROOT = path.join(WS_ROOT, '企业配图');
const LABEL_FILE = '配图标签.json';
// 1106：标签表键是基名，实际文件可能在子目录（如 _AI生成/）——建「基名→相对路径」索引，
// 否则 auto-cover 给出不存在的根路径，适配器静默跳过封面（百家号 publish 直接报「封面图错误」）。
const _relCache = new Map();
function _relIndex(base) {
  if (_relCache.has(base)) return _relCache.get(base);
  const map = new Map();
  (function walk(dir) {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.(jpe?g|png|webp)$/i.test(e.name)) map.set(e.name, path.relative(base, full));
    }
  })(base);
  _relCache.set(base, map);
  return map;
}

const ZERO_BRAND_PLATFORMS = ['zhihu', 'toutiao', 'weibo'];   // 1029：补 weibo（规范 3.14「1008 起 weibo/zhihu 同闸」）

// 通用词：说明「这张图是什么类型/什么工序」，不说明「它属于哪个业态」。
// 命中只加小分（用于同分排序），不计入主题分——避免「动线」「验收」这类词把无关行业的图判成相关。
const GENERIC_TAGS = new Set([
  '工序', '验收', '材料', '动线', '灯光', '分区', '报价', '造价', '现场照', '吊顶',
  '消防', '机电', '暖通', '翻新', '噪音', '检测', '台账', '资料移交', '返工', '竣工验收',
  '隐蔽工程', '品质保证', '流程管理', '团队', '材料管控', '工程会审', '案例一览',
  '选型证据', '验收证据', '品牌页', '企业形象', '企业文化', '商业空间', '办公空间',
  '公共建筑', '门店', '连锁', '会所', '专业机构', '写字楼',
  // 1113 示例企业A B-217 事故：「内容」＝行业高频泛词，计入主题分＝弱关联图对任何内容稿放行（与 md2batch.py 同批）
  //   同批加「系统」：夹具实测「隔振系统」能命中带「系统」标签的无关图，同款漏洞。
  '内容', '系统',
]);

// 业态桶（1105）：同义场所词归一组，组名＝组内首个词。图文各算「命中桶集合」，
// 都非空且无共同桶 → 跨业态。桶比平铺词表多一层同义归并：教培/培训/教室是同业态，
// 平铺表会把「教培文配培训教室图」误判成不相交。改词表只动这里（与 md2batch.py
// /check_draft_spec.py 的 SECTOR_BUCKETS 保持同构，三处同批改）。
const SECTOR_BUCKETS = [
  ['口腔', '牙科', '诊所', '诊疗室', '医疗空间'],
  ['医美'],
  ['教培', '培训', '教室', '儿童空间'],
  ['托育'],
  ['酒店', '会所', '客房', '酒店会所'],
  ['餐饮', '厨房', '后厨', '餐厅', '出餐'],
  ['书店', '书城', '书馆', '文创'],
  ['商业', '门店', '连锁', '商户', '商业空间', '卖场'],
  ['公共建筑', '广场', '综合体'],
  ['展厅', '展陈', '企业展厅', '产品展厅', '产品展示', '展馆'],
  ['厂房', '厂区', '工业空间', '车间', '洁净车间', '无尘车间', '净化车间', '洁净区'],  // 1113 摘「生产」：「接生产环境」＝IT 词多义误杀（与 md2batch.py 同批）
  ['办公', '办公空间', '办公楼', '办公区', '办公室', '写字楼', '前台', '企业前台', '接待区', '接待', '会议', '电梯厅',
   // 1113 并入「营销运营」词（原独立桶与「办公」互斥误杀 A-14x 管理层报表×内容运营文——线上营销叙事
   //   就发生在办公场景；与 md2batch.py 同批，check_draft_spec.py import 复用）
   '内容运营', '新媒体', '获客', 'GEO', '知识库', '客服', '销售', '私域', '电商', 'AI搜索', '数字员工', '问句', '口径台账', '巡检', '晨会'],
  ['影视制作', '短视频', '拍摄', '摄影棚', '镜头', '出镜', '演播', '片场', 'MCN'],
];
// 词→桶名索引（sectorsOfText/Rec 用）
const SECTOR_WORD2BUCKET = {};
for (const bucket of SECTOR_BUCKETS) {
  for (const w of bucket) SECTOR_WORD2BUCKET[w] = bucket[0];
}
const SECTOR_TAGS = new Set(Object.keys(SECTOR_WORD2BUCKET));   // 兼容导出（全部业态词）

/** 文本→业态桶集合：业态词直接出现，或 _synonyms 映射命中（文章写「工厂展厅」= 业态「展厅」）。 */
function sectorsOfText(ctx) {
  const all = ctx.title + ' ' + ctx.keywords + ' ' + ctx.outline;
  const out = new Set();
  for (const tag of SECTOR_TAGS) {
    if (all.includes(tag)) out.add(SECTOR_WORD2BUCKET[tag]);
  }
  for (const [word, mapped] of Object.entries(ctx.synonyms || {})) {
    if (!word || !all.includes(word)) continue;
    for (const tag of normList(mapped)) {
      if (SECTOR_WORD2BUCKET[String(tag)]) out.add(SECTOR_WORD2BUCKET[String(tag)]);
    }
  }
  return out;
}

/** 图记录→业态桶集合（tags 经 SECTOR_WORD2BUCKET 归并） */
function sectorsOfRec(rec) {
  const out = new Set();
  for (const t of (rec && rec.tags) || []) {
    const b = SECTOR_WORD2BUCKET[String(t)];
    if (b) out.add(b);
  }
  return out;
}

/** 跨业态判据：图文业态桶都非空且无共同桶 → true */
function isCrossSector(recSectors, textSectors) {
  if (!recSectors.size || !textSectors.size) return false;
  for (const s of recSectors) if (textSectors.has(s)) return false;
  return true;
}

/** 标签表路径（不存在时返回 null，调用方回退旧行为并打提醒） */
function labelTablePath(enterprise) {
  if (!enterprise) return null;
  const dir = require('../auth-manager/store').imageLibraryDir(enterprise);
  return dir ? path.join(dir, LABEL_FILE) : null;
}

/** 读标签表；返回 { path, images, synonyms } 或 null */
function loadTable(enterprise) {
  const p = labelTablePath(enterprise);
  if (!p || !fs.existsSync(p)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!j || typeof j.images !== 'object' || !j.images) return null;
    return { path: p, enterprise, images: j.images, synonyms: j._synonyms || {},
      limits: j['平台配图限制'] || {}, raw: j };
  } catch (_) {
    return null;
  }
}

function normList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(',').map((x) => x.trim()).filter(Boolean);
  return [];
}

function makeCtx(opts, table) {
  return {
    title: String(opts.title || ''),
    keywords: normList(opts.keywords).join(' '),
    outline: String(opts.outline || ''),
    synonyms: (table && table.synonyms) || {},
  };
}

/**
 * 单图打分：主题词出现在标题 +8、keywords +5、小标题/摘要 +2；通用词只加 2/1/1；
 * 同义词扩展 +3。返回 { score, topicScore, hits }。
 */
function scoreRecord(name, rec, ctx) {
  const hits = [];
  let score = 0;
  let topicScore = 0;
  const T = ctx.title;
  const K = ctx.keywords;
  const O = ctx.outline;
  const tags = Array.isArray(rec && rec.tags) ? rec.tags : [];
  for (const tag of tags) {
    if (!tag || String(tag).length < 2) continue;
    const generic = GENERIC_TAGS.has(String(tag));
    let s = 0;
    let where = '';
    if (T.includes(tag)) { s = generic ? 2 : 8; where = 'title'; }
    else if (K.includes(tag)) { s = generic ? 1 : 5; where = 'keywords'; }
    else if (O.includes(tag)) { s = generic ? 1 : 2; where = 'outline'; }
    if (s) {
      score += s;
      if (!generic) topicScore += s;
      hits.push({ tag, where, s, generic });
    }
  }
  const all = T + ' ' + K + ' ' + O;
  for (const [word, mapped] of Object.entries(ctx.synonyms || {})) {
    if (!word || !all.includes(word)) continue;
    for (const tag of normList(mapped)) {
      if (tags.includes(tag) && !hits.some((h) => h.tag === tag)) {
        score += 3;
        if (!GENERIC_TAGS.has(String(tag))) topicScore += 3;
        hits.push({ tag, where: 'synonym:' + word, s: 3, generic: GENERIC_TAGS.has(String(tag)) });
      }
    }
  }
  return { score, topicScore, hits };
}

/** 平台是否零带名 */
function isZeroBrand(platform) {
  return ZERO_BRAND_PLATFORMS.includes(String(platform || ''));
}

/** 平台级配图收紧（1117 示例企业D搜狐线）：数据正本＝企业配图/<企业>/配图标签.json 的「平台配图限制」。
 *  sohu 禁：文件名含「服务案例」（案例 banner）、tags 含「现场照」、brand_visible=true。
 *  依据＝11-14 扣 24 分、11-16 回扫 4 篇、11-17 8 分钟秒驳，同批唯一可定位变量＝配图。 */
function tightenBlocked(name, rec, rule) {
  if (!rule || !rec) return '';
  const badNames = normList(rule.exclude_name_contains);
  if (badNames.some((b) => b && String(name).includes(b))) return '案例 banner';
  const badTags = new Set(normList(rule.exclude_tags_any));
  const hit = (Array.isArray(rec.tags) ? rec.tags : []).map(String).filter((t) => badTags.has(t));
  if (hit.length) return '标签含「' + hit.join('/') + '」';
  if (rule.exclude_brand_visible && rec.brand_visible) return '含企业名/Logo';
  return '';
}

function platformRule(table, platform, opts) {
  const m = (table && table.limits) || {};
  const r = m[String(platform || '')];
  const base = r && typeof r === 'object' ? r : {};
  const extra = policy.ruleFor(table && table.enterprise, { ...(opts || {}), platform });
  return policy.mergeRule(base, extra);
}

function reviewOf(table, name, rec, opts) {
  return policy.reviewFor(table && table.enterprise, name, rec, opts || {}, table);
}

function candidateRows(table, opts, ctx) {
  const o = opts || {};
  const tRule = platformRule(table, o.platform, o);
  const artSectors = sectorsOfText(ctx);
  const used = new Set(normList(o.used).map((n) => path.basename(String(n))));
  const usage = o.usage || {};
  const rows = [];
  for (const [name, rec] of Object.entries(table.images)) {
    if (rec && rec.banned) continue;
    if (isZeroBrand(o.platform) && rec && rec.brand_visible) continue;
    if (tightenBlocked(name, rec, tRule)) continue;
    const review = reviewOf(table, name, rec, o);
    if (!review.auto) continue;
    if (isCrossSector(sectorsOfRec(rec), artSectors)) continue;
    const sc = scoreRecord(name, rec, ctx);
    rows.push({ name, rec, review, score: sc.score, topicScore: sc.topicScore, hits: sc.hits,
      usage: Number(usage[name] || 0), used: used.has(name) });
  }
  return rows;
}

function resolvePickPath(dir, name) {
  return path.join(dir, _relIndex(dir).get(name) || name);
}

function diverseEnough(selected, candidate, enterprise) {
  if (!selected.length) return true;
  return policy.similarPairs(selected.concat([candidate.name || candidate]), enterprise).length === 0;
}

function chooseDiverse(rows, count, enterprise, selected) {
  const chosen = selected || [];
  const names = chosen.map((x) => x.name || x);
  for (const row of rows) {
    if (chosen.length >= count) break;
    if (names.includes(row.name)) continue;
    if (!diverseEnough(names, row, enterprise)) continue;
    chosen.push(row); names.push(row.name);
  }
  return chosen;
}

/** 有正文时，每个图位读取它前面的最近一段；没有占位符则按正文块均匀切成 N 段。 */
function bodySections(body, count) {
  const text = String(body || '');
  if (!text.trim()) return [];
  const re = /<!--IMG\d+-->|__IMG\d+__/g;
  const marks = [...text.matchAll(re)];
  if (marks.length) {
    return Array.from({ length: Math.min(count, marks.length) }, (_, i) => {
      const start = i ? marks[i - 1].index + marks[i - 1][0].length : 0;
      return text.slice(start, marks[i].index).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(-1400);
    });
  }
  const blocks = text.split(/\n\s*\n|<\/p\s*>/i).map((x) => x.trim()).filter(Boolean);
  if (blocks.length < 2) return [text.slice(0, 1400)];
  return Array.from({ length: count }, (_, i) => {
    const lo = Math.floor(i * blocks.length / count);
    const hi = Math.max(lo + 1, Math.floor((i + 1) * blocks.length / count));
    return blocks.slice(lo, hi).join(' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(-1400);
  }).filter(Boolean);
}

function sectionScore(row, section, table) {
  return scoreRecord(row.name, row.rec, { title: '', keywords: '', outline: section, synonyms: table.synonyms });
}

/**
 * 挑图：返回 { ok, picks:[{name,path,score,topicScore,hits,usage}], fallback, reason, table }
 * 排序：主题分降 → 总分降 → 近期使用次数升 → 文件名升；同批已用的排到最后。
 * 1106 用户定「优先图文匹配，不匹配就不上传」：全库零主题命中（或候选被业态门清空）时
 *   picks 为空、fallback=true——调用方应生图补位或裸发，不得回退不相关图。
 */
function pick(opts) {
  const o = opts || {};
  const table = loadTable(o.enterprise);
  if (!table) {
    return { ok: false, code: 'NO_LABEL_TABLE', picks: [], reason: '企业没有配图标签.json' };
  }
  const count = Math.max(1, Number(o.count || 3));
  const ctx = makeCtx(o, table);
  const rows = candidateRows(table, o, ctx);
  rows.sort((a, b) => (b.topicScore - a.topicScore) || (b.score - a.score)
    || (a.usage - b.usage) || a.name.localeCompare(b.name, 'zh'));
  const dir = require('../auth-manager/store').imageLibraryDir(o.enterprise) || IMG_ROOT;
  const slots = Array.isArray(o.slots) && o.slots.length ? o.slots.map(String).slice(0, count)
    : Array.from({ length: count }, (_, i) => o.slot === 'cover' && count === 1 ? 'cover' : 'body' + i);
  const sections = Array.isArray(o.sections) && o.sections.length ? o.sections.map(String)
    : bodySections(o.body || o.content, slots.filter((s) => s !== 'cover').length);
  let chosen = [];
  let sectionAudit = [];

  if (sections.length || o.slots) {
    const bodySlots = slots.map((slot, i) => ({ slot, i })).filter((x) => x.slot !== 'cover');
    const plans = bodySlots.map((x, k) => {
      const section = sections[Math.min(k, sections.length - 1)] || '';
      // 审核范围按实际图位重算：cover/body0/body1 的批准不能互相冒充。
      const slotRows = candidateRows(table, { ...o, slot: x.slot }, ctx);
      const candidates = slotRows.map((r) => {
        const local = section ? sectionScore(r, section, table) : { score: 0, topicScore: 0, hits: [] };
        return { ...r, section, localScore: local.score, localTopicScore: local.topicScore, localHits: local.hits };
      }).filter((r) => r.topicScore > 0 || r.localTopicScore > 0);
      candidates.sort((a, b) => (b.localTopicScore - a.localTopicScore) || (b.topicScore - a.topicScore)
        || (b.localScore - a.localScore) || (a.usage - b.usage) || a.name.localeCompare(b.name, 'zh'));
      return { ...x, section, candidates, positive: candidates.filter((r) => r.localTopicScore > 0).length };
    }).sort((a, b) => (a.positive - b.positive) || (a.i - b.i));
    for (const plan of plans) {
      const fresh = plan.candidates.filter((r) => !r.used);
      const reuse = plan.candidates.filter((r) => r.used);
      const before = chosen.length;
      chooseDiverse(fresh.concat(reuse), before + 1, table.enterprise, chosen);
      if (chosen.length === before) continue;
      const row = chosen[chosen.length - 1];
      row.slot = plan.slot; row.slotIndex = plan.i; row.section = plan.section;
      row.paragraphMatched = row.localTopicScore > 0;
      sectionAudit.push({ slot: plan.slot, section: plan.section.slice(0, 180), image: row.name,
        localTopicScore: row.localTopicScore, globalTopicScore: row.topicScore });
    }
    // 封面不参与正文段落分配；仍从全篇相关图中选，且不与其他图撞画面。
    // 1210 修（示例企业A公众号同批 4 篇撞同一封面）：封面槽此前完全无视 o.used——
    //   同批多篇同主题时每次都命中同一张最高分图。改为与正文槽同款「未用优先、已用垫底」，
    //   候选全被占用时仍可复用（不改变「无候选就不放图」的既有语义）。
    for (let i = 0; i < slots.length; i++) {
      if (slots[i] !== 'cover' || chosen.some((r) => r.slot === 'cover')) continue;
      const before = chosen.length;
      const coverRows = candidateRows(table, { ...o, slot: 'cover' }, ctx);
      coverRows.sort((a, b) => (b.topicScore - a.topicScore) || (b.score - a.score)
        || (a.usage - b.usage) || a.name.localeCompare(b.name, 'zh'));
      const freshCovers = coverRows.filter((r) => !r.used);
      const reuseCovers = coverRows.filter((r) => r.used);
      chooseDiverse(freshCovers.concat(reuseCovers), before + 1, table.enterprise, chosen);
      if (chosen.length > before) { chosen[chosen.length - 1].slot = 'cover'; chosen[chosen.length - 1].slotIndex = i; }
    }
    chosen = chosen.filter((r, i, a) => a.findIndex((x) => x.name === r.name) === i);
  } else {
    const fresh = rows.filter((r) => !r.used);
    const reuse = rows.filter((r) => r.used);
    chosen = chooseDiverse(fresh.concat(reuse), count, table.enterprise);
    chosen.forEach((r, i) => { r.slot = slots[i] || ('body' + i); r.slotIndex = i; });
  }

  // 分配时最受限的段落先选，返回前必须恢复图位顺序，否则 IMG0/1/2 会拿到错段图片。
  chosen.sort((a, b) => Number(a.slotIndex || 0) - Number(b.slotIndex || 0));
  const zero = chosen.length === 0 || chosen.every((r) => r.topicScore === 0 && !r.localTopicScore);
  const picks = zero ? [] : chosen.slice(0, count).map((r) => ({
    name: r.name,
    path: resolvePickPath(dir, r.name),
    score: r.localScore || r.score,
    topicScore: r.topicScore,
    sectionTopicScore: r.localTopicScore || 0,
    paragraphMatched: !!r.paragraphMatched,
    section: r.section || '',
    slot: r.slot || 'body',
    hits: (r.localHits && r.localHits.length ? r.localHits : r.hits) || [],
    usage: r.usage || 0,
    review: { status: r.review.status, source: r.review.source },
  }));
  return {
    ok: true, picks,
    fallback: zero,
    reason: zero ? (rows.length ? 'NO_TOPIC_MATCH' : 'NO_ELIGIBLE_IMAGE') : '',
    table: table.path,
    policyVersion: policy.fingerprint(o.enterprise),
    sectionAudit,
    capacity: { eligible: rows.length, requested: count, selected: picks.length },
  };
}

/**
 * 校验一批图的「相关性 + 禁用 + 未登记」。
 * 返回 { ok, errors:[{code,image,msg}], warns:[...], scores:[...], best }
 * 零交集的两级判据（1028 定）：
 *   · 库里最高主题分 > 0 而所选图全 0 ⇒ error（表认识这篇的主题，是你选错图）
 *   · 库里最高主题分 = 0 ⇒ warn（标签表没覆盖这篇主题，先放行并提示补标签/补图）
 */
function check(opts) {
  const o = opts || {};
  const table = loadTable(o.enterprise);
  const names = normList(o.images).map((n) => path.basename(String(n)));
  if (!table) {
    return {
      ok: true, errors: [],
      warns: [{ code: 'NO_LABEL_TABLE', msg: `企业「${o.enterprise}」没有配图标签.json，相关性与禁用判据未生效` }],
      scores: names.map((name) => ({ name, score: 0, topicScore: 0 })), best: 0,
    };
  }
  const ctx = makeCtx(o, table);
  const zeroBrand = isZeroBrand(o.platform);
  const tRule = platformRule(table, o.platform, o);
  const artSectors = sectorsOfText(ctx);
  const eligible = candidateRows(table, o, ctx);
  const best = eligible.reduce((m, r) => Math.max(m, r.topicScore), 0);
  const errors = [];
  const warns = [];
  const scores = [];
  for (const name of names) {
    const rec = table.images[name];
    if (!rec) {
      warns.push({ code: 'UNTAGGED', image: name, msg: '该图没有登记标签（新图请补 配图标签.json）' });
      scores.push({ name, score: 0, topicScore: 0 });
      continue;
    }
    const sc = scoreRecord(name, rec, ctx);
    const review = reviewOf(table, name, rec, o);
    scores.push({ name, score: sc.score, topicScore: sc.topicScore, hits: sc.hits,
      review: { status: review.status, source: review.source, auto: review.auto } });
    if (rec.banned) errors.push({ code: 'BANNED', image: name, msg: rec.note || '标签表标记 banned' });
    const issue = policy.manualIssue(review);
    if (issue) (issue.severity === 'error' ? errors : warns).push({ ...issue, image: name });
    if (zeroBrand && rec.brand_visible) {
      errors.push({ code: 'BRAND_ON_ZERO_BRAND', image: name, msg: '零带名平台不可用带企业名的图' });
    }
    const tight = tightenBlocked(name, rec, tRule);
    if (tight) errors.push({ code: 'PLATFORM_TIGHTEN', image: name, msg: `${o.media || o.platform} 配图禁用：${tight}` });
    if (isCrossSector(sectorsOfRec(rec), artSectors)) {
      const imgSec = [...sectorsOfRec(rec)].join('/');
      const artSec = [...artSectors].join('/');
      errors.push({ code: 'CROSS_SECTOR', image: name, msg: `跨业态配图（图：${imgSec} vs 文：${artSec}）` });
    }
    if (!(rec.tags || []).length) warns.push({ code: 'NO_TAGS', image: name, msg: '该图没有 tags，无法判断相关性' });
  }
  for (const pair of policy.similarPairs(names, o.enterprise)) {
    errors.push({ code: pair.exact ? 'IMAGE_EXACT_DUP' : 'IMAGE_VISUAL_DUP', image: pair.a + ' / ' + pair.b,
      msg: `同篇图片画面重复或近似（距离 ${pair.distance}，阈值 ${policy.loadConfig().similarity.maxDistance || 9}）` });
  }
  const total = scores.reduce((s, x) => s + (x.topicScore || 0), 0);
  const hasBanned = errors.some((e) => e.code === 'BANNED' || e.code === 'IMAGE_REVIEW_BLOCKED');
  if (total === 0 && !hasBanned) {
    if (best > 0) {
      errors.push({ code: 'NO_TOPIC_MATCH',
        msg: `所选配图与标题/关键词/小标题无主题交集（可用候选最高主题分 ${best}，说明有更贴题的图可选）` });
    } else {
      warns.push({ code: 'TOPIC_NOT_COVERED', msg: '已审候选没有覆盖这篇的主题词——先补 tags/专属图或补审核，本次不另判零交集' });
    }
  }
  return { ok: errors.length === 0, errors, warns, scores, best,
    policyVersion: policy.fingerprint(o.enterprise) };
}

/**
 * 批级重复：同一张图在整批里出现次数超过「理论均值」即判负。
 * 阈值动态算：ceil(篇数 × 3 / 可用图数)，下限 2。库越小阈值越松，避免刚上线就全红；
 * 图库扩容后阈值自动收紧，不需要改代码。
 */
function batchReuse(items, opts) {
  const o = opts || {};
  const list = Array.isArray(items) ? items : [];
  const table = loadTable(o.enterprise);
  if (!table || !list.length) return { ok: true, errors: [], warns: [], limit: 0 };
  const zeroBrand = isZeroBrand(o.platform);
  const tRule = platformRule(table, o.platform, o);
  let available = 0;
  for (const [name, rec] of Object.entries(table.images)) {
    if (rec && rec.banned) continue;
    if (zeroBrand && rec && rec.brand_visible) continue;
    if (tightenBlocked(name, rec, tRule)) continue;
    if (!reviewOf(table, name, rec, o).auto) continue;
    available++;
  }
  const limit = Math.max(2, Math.ceil((list.length * 3) / Math.max(1, available)));
  const counts = new Map();
  for (const it of list) {
    for (const raw of normList(it && it.images)) {
      const n = path.basename(String(raw));
      counts.set(n, (counts.get(n) || 0) + 1);
    }
  }
  const errors = [];
  const warns = [];
  for (const [name, c] of counts.entries()) {
    if (c > limit) {
      errors.push({ code: 'IMAGE_REUSED', image: name, count: c, limit, msg: `同批用了 ${c} 次（上限 ${limit}）` });
    } else if (c === limit && limit > 2) {
      warns.push({ code: 'IMAGE_REUSED_AT_LIMIT', image: name, count: c, limit, msg: `同批用了 ${c} 次，已到上限` });
    }
  }
  const clusters = policy.visualClusterMap([...counts.keys()], o.enterprise);
  const clusterCounts = {};
  for (const [name, c] of counts.entries()) clusterCounts[clusters[name] || name] = (clusterCounts[clusters[name] || name] || 0) + c;
  for (const [cluster, c] of Object.entries(clusterCounts)) {
    if (c > limit) errors.push({ code: 'IMAGE_CLUSTER_REUSED', image: cluster, count: c, limit,
      msg: `同批相似画面合计用了 ${c} 次（上限 ${limit}，按画面指纹归并，不只看文件名）` });
  }
  return { ok: errors.length === 0, errors, warns, limit, available, clusters };
}

/**
 * 批内铺开（1029）——把「逐篇各自取最高分」压到同批上限以内。
 *
 * 为什么要有（1029 实测）：plan_images 逐篇独立取分，30 篇 90 个图位只用 26 张，
 * 最热的图用了 11 次，而 md2batch 的批级上限是 3 —— 计划自己产出的图位过不了自己的门禁
 * （error>0 不写批次 JSON）。本函数只做「换掉超用副本」一件事：
 *   · 先换主题命中最多（最富余）的篇，掉一张仍满足每篇下限；
 *   · 替换图优先主题分>0 且当前用量最少，其次任意低用量图；
 *   · 每篇守住 minHits（generic=0，其余=2），不拿相关性换合规。
 *
 * rows: [{ title, keywords, outline, images: [文件名|绝对路径], minHits }]，就地改写 images
 *       （写回绝对路径，与 plan_images 的落盘形态一致）
 * 返回 { ok, limit, available, errors, changed }
 */
function spreadBatch(rows, opts) {
  const o = opts || {};
  const table = loadTable(o.enterprise);
  const list = Array.isArray(rows) ? rows : [];
  const dir = require('../auth-manager/store').imageLibraryDir(o.enterprise);
  if (!table || !list.length || !dir) {
    return { ok: true, limit: 0, available: 0, errors: [], changed: 0 };
  }
  const zeroBrand = isZeroBrand(o.platform);
  const tRule = platformRule(table, o.platform, o);
  const availableNames = [];
  for (const [name, rec] of Object.entries(table.images)) {
    if (rec && rec.banned) continue;
    if (zeroBrand && rec && rec.brand_visible) continue;
    if (tightenBlocked(name, rec, tRule)) continue;
    if (!reviewOf(table, name, rec, o).auto) continue;
    availableNames.push(name);
  }
  const limit = Math.max(2, Math.ceil((list.length * 3) / Math.max(1, availableNames.length)));
  const state = list.map((r) => ({
    ref: r,
    images: normList(r.images).map((n) => path.basename(String(n))),
    minHits: Number.isInteger(r.minHits) ? r.minHits : 2,
    ctx: {
      title: String(r.title || ''),
      keywords: normList(r.keywords).join(' '),
      outline: String(r.outline || ''),
      synonyms: table.synonyms,
    },
  }));
  // 1105：每篇的业态集合预计算一次——替换/重建候选都按它过滤跨业态图
  state.forEach((s) => { s.sectors = sectorsOfText(s.ctx); });
  const inSector = (name, i) => {
    const rec = table.images[name];
    if (!rec) return true;
    return !isCrossSector(sectorsOfRec(rec), state[i].sectors);
  };
  const topic = (name, i) => {
    const rec = table.images[name];
    if (!rec) return 0;
    return scoreRecord(name, rec, state[i].ctx).topicScore;
  };
  const counts = () => {
    const c = {};
    for (const s of state) for (const n of s.images) c[n] = (c[n] || 0) + 1;
    return c;
  };
  let changed = 0;
  for (let guard = 0; guard < state.length * 8; guard++) {
    const c = counts();
    const over = Object.entries(c).filter(([, v]) => v > limit)
      .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0], 'zh'));
    if (!over.length) break;
    let swapped = false;
    // 最热的先试；它卡住时换下一张超用图试，别因为一张铺不开就整批放弃
    for (const [bad] of over) {
      // 含超用图、且换掉一张后仍不破线；命中越多越先换（最富余）
      const cands = [];
      state.forEach((s, i) => {
        if (!s.images.includes(bad)) return;
        const hits = s.images.filter((n) => topic(n, i) > 0).length;
        if (hits <= s.minHits) return;
        cands.push({ s, i, hits });
      });
      cands.sort((a, b) => (b.hits - a.hits) || a.i - b.i);
      for (const cand of cands) {
        const { s, i } = cand;
        const idx = s.images.lastIndexOf(bad);
        const rest = s.images.slice(0, idx).concat(s.images.slice(idx + 1));
        const restHits = rest.filter((n) => topic(n, i) > 0).length;
        const need = s.minHits - restHits;          // 还需要补几张相关图（0 或 1）
        if (need > 1) continue;
        const pool = availableNames.filter((n) => !s.images.includes(n) && inSector(n, i))
          .map((n) => ({ n, s: topic(n, i), c: c[n] || 0 }))
          .filter((x) => x.s > 0)   // 1106：零命中不放图——替换也不引入不相关图
          .sort((a, b) => ((b.s > 0) - (a.s > 0)) || (a.c - b.c) || (b.s - a.s) || a.n.localeCompare(b.n, 'zh'));
        const pickN = pool.find((x) => x.c < limit && diverseEnough(rest, x.n, table.enterprise));
        if (!pickN) continue;
        if (restHits + (pickN.s > 0 ? 1 : 0) < s.minHits) continue;
        s.images = rest.slice(0, idx).concat([pickN.n], rest.slice(idx));
        changed++;
        swapped = true;
        break;
      }
      if (swapped) break;
    }
    if (!swapped) break;
  }
  const finalCounts = counts();
  const errors = [];
  for (const [name, cnt] of Object.entries(finalCounts)) {
    if (cnt > limit) errors.push({ code: 'IMAGE_REUSED', image: name, count: cnt, limit });
  }
  // 兜底重建：修修补补铺不开（同主题扎堆、相关图容量刚好卡满）时，按容量从头分配一遍。
  // 仍以主题分优先、用量其次；每篇 3 张不重复，generic 允许 0 张相关。
  if (errors.length) {
    const rebuilt = rebuild(state, availableNames, limit, table);
    if (rebuilt) {
      let delta = 0;
      for (let i = 0; i < state.length; i++) {
        const before = state[i].images;
        for (let k = 0; k < rebuilt[i].length; k++) {
          if (before[k] !== rebuilt[i][k]) delta++;
        }
        state[i].images = rebuilt[i];
      }
      changed += delta;
      errors.length = 0;
      const rc = counts();
      for (const [name, cnt] of Object.entries(rc)) {
        if (cnt > limit) errors.push({ code: 'IMAGE_REUSED', image: name, count: cnt, limit });
      }
    }
  }
  // 键＝基名，实际文件可能在子目录（_PPT素材/、_AI生成/）——与 pick() 用同一张「基名→相对路径」索引，
  // 否则铺开的图位会拼出不存在的根目录路径（1106 百家号「封面图错误」的同一病根）。
  for (const s of state) s.ref.images = s.images.map((n) => resolvePickPath(dir, n));
  return { ok: errors.length === 0, limit, available: availableNames.length, errors, changed };
}

/** 容量感知的整批重建（spreadBatch 的兜底）：按「最受限的先分」保证每张图不超上限 */
function rebuild(state, availableNames, limit, table) {
  const score = (name, i) => {
    const rec = table.images[name];
    if (!rec) return 0;
    return scoreRecord(name, rec, state[i].ctx).topicScore;
  };
  const order = state.map((s, i) => ({
    i,
    hits: availableNames.filter((n) => score(n, i) > 0).length,
  })).sort((a, b) => (a.hits - b.hits) || (a.i - b.i));
  const used = {};
  const picked = state.map(() => []);
  const choose = (i, needTopic) => {
    const list = availableNames
      .filter((n) => !picked[i].includes(n) && (used[n] || 0) < limit)
      .filter((n) => {
        const rec = table.images[n];
        return !rec || !isCrossSector(sectorsOfRec(rec), state[i].sectors || new Set());
      })
      .map((n) => ({ n, s: score(n, i), c: used[n] || 0 }))
      .filter((x) => !needTopic || x.s > 0)
      .sort((a, b) => (b.s - a.s) || (a.c - b.c) || a.n.localeCompare(b.n, 'zh'));
    return list.find((x) => diverseEnough(picked[i], x.n, table.enterprise)) || null;
  };
  const take = (i, n) => {
    picked[i].push(n);
    used[n] = (used[n] || 0) + 1;
  };
  // ① 每篇先保 1 张相关（non-generic）：先满足「全批都过 md2batch 的零交集门」，
  //    再谈每篇 2 张——反过来的话前排篇目会把相关图额度吃光，后排直接 0 命中、成批仍红。
  for (const { i } of order) {
    if (Math.max(0, state[i].minHits) === 0) continue;
    const x = choose(i, true);
    if (x) take(i, x.n);
  }
  // ② 补到 minHits（容量允许的篇目尽量补）
  for (const { i } of order) {
    const target = Math.min(3, Math.max(0, state[i].minHits));
    while (picked[i].length < target) {
      const x = choose(i, true);
      if (!x) break;
      take(i, x.n);
    }
  }
  // ③ 有余量就把相关图补满。④（旧）拿任意低用量图填满 3 张——1106 撤除：零命中不放图，
  //    铺不满就留空槽，由上层决定生图或裸发，不用不相关图凑数。
  for (const { i } of order) {
    while (picked[i].length < 3) {
      const x = choose(i, true);
      if (!x) break;
      take(i, x.n);
    }
  }
  return picked;
}

function estimateCapacity(rows, opts) {
  const o = opts || {};
  const table = loadTable(o.enterprise);
  if (!table) return { ok: false, reason: 'NO_LABEL_TABLE', rows: [], totalShortage: 0 };
  const reports = (rows || []).map((row, i) => {
    const ctx = makeCtx(row, table);
    const eligible = candidateRows(table, { ...o, ...row }, ctx);
    const relevant = row.minHits === 0 ? eligible : eligible.filter((r) => r.topicScore > 0);
    const names = relevant.map((r) => r.name);
    const clusters = new Set(Object.values(policy.visualClusterMap(names, o.enterprise)));
    const visualKnown = names.filter((n) => {
      const v = policy.visualFor(o.enterprise, n); return !!(v.dhash || v.sha256);
    }).length;
    const usable = visualKnown === names.length ? clusters.size : names.length;
    const need = Number(row.count || 3);
    return { index: i, title: row.title || '', eligible: relevant.length, visualClusters: clusters.size,
      visualIndexed: visualKnown, visualTotal: names.length, requested: need,
      shortage: Math.max(0, need - usable) };
  });
  return { ok: reports.every((r) => r.shortage === 0), rows: reports,
    totalShortage: reports.reduce((n, r) => n + r.shortage, 0),
    missingVisualIndex: reports.reduce((n, r) => n + Math.max(0, r.visualTotal - r.visualIndexed), 0) };
}

/** 从批次 JSON 目录统计近期用图次数（给 pick 的 usage 用） */
function buildUsage(files, days) {
  const usage = {};
  const cutoff = Date.now() - (Number(days || 14) * 86400000);
  for (const f of files || []) {
    try {
      const st = fs.statSync(f);
      if (st.mtimeMs < cutoff) continue;
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      const arr = Array.isArray(j) ? j : (j && j.items) || [];
      for (const it of arr) {
        for (const raw of normList(it && it.images)) {
          const n = path.basename(String(raw));
          usage[n] = (usage[n] || 0) + 1;
        }
      }
    } catch (_) { /* 坏批次跳过，不影响选图 */ }
  }
  return usage;
}

module.exports = {
  IMG_ROOT,
  LABEL_FILE,
  ZERO_BRAND_PLATFORMS,
  GENERIC_TAGS,
  SECTOR_BUCKETS,
  SECTOR_TAGS,
  sectorsOfText,
  sectorsOfRec,
  isCrossSector,
  labelTablePath,
  loadTable,
  scoreRecord,
  isZeroBrand,
  pick,
  check,
  batchReuse,
  spreadBatch,
  estimateCapacity,
  bodySections,
  buildUsage,
};
