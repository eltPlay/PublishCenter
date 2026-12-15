// ports.js —— CDP 端口与本地服务端口的**唯一来源**（0915 用户定：以后会有多个企业各跑每日批次）
//
// 为什么要有这个文件：端口原来按「平台」写死，而且写了**两份**（auth-manager/platforms.js 与
// config.json 各 15 个），两份还分别被不同进程使用（9876 授权中心读 platforms.js、index.js 发布读
// config.json）。一个平台全场只有一个 Chrome 实例 → 两个企业要同时用同一平台必然冲突：跨企业是
// driver.ensureChrome 发现 profile 不匹配直接 taskkill（后到者杀掉先到者），人工查看还会看到别家账号。
//
// 现口径（企业 × 平台）：
//     端口 = 平台基址（platforms.js 的 portBase） + 企业偏移（enterprises.json 的 portOffsets，100 的倍数）
//   示例企业A 0 → 9231-9254（沿用原值，历史命令/文档里的号对示例企业A仍然有效）
//   example_client_a 100 → 9331-9354 ；示例企业B 200 → 9431-9454
// 于是「企业 × 平台」各有一个独立实例，跨企业并行成为天然性质（不再靠避让/互杀兜）；
// **同企业同平台仍然必须串行**（同一个账号不该并发）——那半边继续由 lib/publock.js 管（键=企业/平台）。
//
// ⚠ 改端口只改这里与 enterprises.json 的 portOffsets；**别在别处再写一份端口表**——
//   自检「1f. 端口分配」会拦住重复定义与端口撞车。
//
// ============================ 端口 band（0922 M1） ============================
// 平行副本与老工作空间必须**整段错开**，否则副本的浏览器/服务会与老空间抢同一端口，
// 表现为「浏览器起不来 / CDP 连不上 / 连上了别人的实例」，而报错信息不会提端口被占。
//
// band 是**唯一施加点**：平台端口、保留端口判定、服务端口，全部在这里加一次。
//   ⚠ 只给 portFor 加 band 而**不给保留端口判定加**，是这套改造里最容易犯的错：
//     副本里 10222 不再被识别为保留端口，企业段撞上它时 `portFor` 不会报错（静默）。
//   ⚠ 平台端口与保留端口的撞车判定**乘 band 不变**：两边同时 +band，比较结果相同；
//     这里仍然显式写出 +band，是为了让读代码的人看得到这件事，不靠脑补。
//
// 取值来源（优先级从高到低）：环境变量 `WS_PORT_BAND` → `publish-pipeline/config.json` 的顶层 `portBand` → 0
//   老工作空间保持 0（= 现状，历史命令与文档里的号照旧有效）；副本设 1000。
const fs = require('fs');
const path = require('path');
const platforms = require('./platforms');
const { writeJsonAtomic } = require('../lib/atomic-write');

const ENT_FILE = path.join(__dirname, 'enterprises.json');
const CFG_FILE = path.join(__dirname, '..', 'config.json');
const STRIDE = 100;                       // 每个企业占一段：基址 + 100 × 序号

// 服务端口（**基号**；真正对外用 svcPort()/reservedPorts() 取加过 band 的值）。
// 为什么收在这张表里：它们原先各自写死在消费者里（server.js 的 9876、start-auth-manager.bat 的 URL、
// sites/official-site 的 9255、config.json externalInstances 的 9222），加 band 时要一个个去改，
// 漏一个就是「副本与老空间抢同一端口」。
const SVC_BASE = {
  geo: 9222,             // GEO 官网/后台实例（geo.example.com，独立 profile）
  imgServer: 8791,       // 本地图片中转服务（img_server.js）
  officialSite: 9255,    // 示例企业A官网(example.com) 独立链路 sites/official-site
  publishCenter: 9876,   // 发布中心/授权中心（兼空闲实例回收器宿主）
  deployHttp: 8443,      // 客户机 HTTP 双向通道（deploy_http_server.js，0929 因网段封 445 启用）
  frpControl: 7000,      // frp 服务端控制口（frps，1106；仅客户 VLAN 可连，防火墙限 203.0.113.10/24）
  frpTunnelYunyi: 15516, // frp 隧道口：示例企业A机 SSH（绑 127.0.0.1+防火墙 loopback-only；按需转发、非长期）
  spare: 9877,           // 预留
};
const SVC_LABEL = {
  geo: 'GEO 官网/后台实例（geo.example.com，独立 profile）',
  imgServer: '本地图片中转服务（img_server.js）',
  officialSite: '示例企业A官网(example.com) 独立链路 sites/official-site',
  publishCenter: '发布中心/授权中心',
  deployHttp: '客户机 HTTP 双向通道（下行拉包/上行 bundle+日志）',
  spare: '预留',
};
// 保留端口（基号表）：不属于本套平台实例分配范围，分配时必须避开。
// ⚠ 保留 `RESERVED` 这个名字与「键=基号」的形态：既有消费方按它查基号。
const RESERVED = {};
for (const [k, v] of Object.entries(SVC_BASE)) RESERVED[v] = SVC_LABEL[k];

function readBand() {
  const env = process.env.WS_PORT_BAND;
  if (env !== undefined && String(env).trim() !== '') {
    const n = Number(env);
    if (!Number.isInteger(n) || n < 0) throw new Error('WS_PORT_BAND 非法：' + env + '（应为非负整数）');
    return n;
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    if (cfg.portBand === undefined || cfg.portBand === null) return 0;
    const n = Number(cfg.portBand);
    if (!Number.isInteger(n) || n < 0) throw new Error('config.json 的 portBand 非法：' + cfg.portBand + '（应为非负整数）');
    return n;
  } catch (e) {
    if (e && /portBand 非法/.test(e.message)) throw e;   // 写错了要报，不许静默按 0
    return 0;                                            // 配置读不到（只读校验场景）按 0
  }
}

let BAND = readBand();

/** 当前端口 band */
function band() { return BAND; }
/** 基号 → 本空间的真实端口 */
function banded(p) { return p + BAND; }
/** 某个服务端口（band 已生效）：svcPort('publishCenter') */
function svcPort(name) {
  if (!(name in SVC_BASE)) throw new Error('未知服务端口：' + name + '（可选：' + Object.keys(SVC_BASE).join('/') + '）');
  return banded(SVC_BASE[name]);
}
/** 发布中心/授权中心端口（9876 → 副本 10876）——server.js 与 launcher 都从这里取 */
function publishCenterPort() { return svcPort('publishCenter'); }
/** 保留端口表（band 已生效的副本），自检/文档用它打印 */
function reservedPorts() {
  const out = {};
  for (const [p, label] of Object.entries(RESERVED)) out[Number(p) + BAND] = label;
  return out;
}
/** 查某端口是不是保留端口（**传入的是真实端口**，函数内部减 band 回基号表） */
function reservedLabel(p) { return RESERVED[p - BAND]; }

let cache = null;                          // { 企业名: 偏移 }
let cacheSource = null;

function readEntFile() {
  try {
    const e = JSON.parse(fs.readFileSync(ENT_FILE, 'utf8'));
    return (e && Array.isArray(e.list)) ? e : { list: [], active: null };
  } catch (_) { return { list: [], active: null }; }
}

// 取偏移表：显式配置优先；缺失的企业按顺序分配下一个空闲 100 倍数并**回写** enterprises.json（自愈）。
function load() {
  const e = readEntFile();
  const source = JSON.stringify(e);
  if (cache && cacheSource === source) return cache;
  const off = { ...(e.portOffsets || {}) };
  let dirty = false;
  const used = new Set(Object.values(off).map(Number));
  for (const ent of e.list) {
    if (off[ent] === undefined || off[ent] === null) {
      let slot = 0;
      while (used.has(slot) || isReservedRange(slot)) slot += STRIDE;
      off[ent] = slot;
      used.add(slot);
      dirty = true;
    }
  }
  // 撞车即炸（宁可起不来，也不要两个企业悄悄抢同一段端口）
  const seen = new Map();
  for (const [ent, v] of Object.entries(off)) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n % STRIDE !== 0) throw new Error('企业端口偏移非法：' + ent + '=' + v + '（应为 ' + STRIDE + ' 的非负整数倍）');
    if (seen.has(n)) throw new Error('企业端口偏移撞车：' + ent + ' 与 ' + seen.get(n) + ' 都是 ' + n);
    seen.set(n, ent);
  }
  if (dirty) {
    try { e.portOffsets = off; writeJsonAtomic(ENT_FILE, e); }
    catch (err) { /* 只读场景（如部署机只读校验）不阻断，按内存值继续 */ }
  }
  cache = off;
  cacheSource = JSON.stringify(e);
  return cache;
}

// 企业偏移 offset 会不会把某个保留端口撞进平台段。
// ⚠ 这个判据对 band **不变**（保留端口与平台端口同时 +band，比较结果相同），
//   这里仍显式两边都加 band，是为了让人一眼看到它是 band 安全的。
function isReservedRange(offset) {
  for (const p of Object.keys(RESERVED)) {
    const d = (Number(p) + BAND) - offset;
    if (d >= 9230 + BAND && d <= 9260 + BAND) return true;
  }
  return false;
}

function reload() { cache = null; BAND = readBand(); return load(); }

function offsetOf(ent) {
  const off = load();
  if (!readEntFile().list.includes(ent) || !Object.hasOwn(off, ent)) throw new Error('未知企业（enterprises.json 里没有）：' + ent);
  return Number(off[ent]);
}

/** 唯一入口：企业 × 平台的 CDP 端口（band 已生效） */
function portFor(ent, platform) {
  const pf = platforms[platform];
  if (!pf) throw new Error('未知平台：' + platform);
  if (!pf.portBase) throw new Error('平台缺少 portBase：' + platform + '（见 auth-manager/platforms.js）');
  const p = pf.portBase + offsetOf(ent) + BAND;
  const rl = reservedLabel(p);
  if (rl) throw new Error('端口 ' + p + '（' + ent + '/' + platform + '）与保留端口冲突：' + rl);
  return p;
}

/** 该企业全部平台端口 { 平台: 端口 }（启动/自检/列表用） */
function portsOf(ent) {
  const out = {};
  for (const k of Object.keys(platforms)) out[k] = portFor(ent, k);
  return out;
}

/** 全量 { 企业: { 平台: 端口 } }（自检唯一性用） */
function allPorts() {
  const out = {};
  for (const ent of readEntFile().list) out[ent] = portsOf(ent);
  return out;
}

/** 校验：企业段之间不重叠、不与保留端口冲突（selfcheck / test-ports 调用，返回问题数组） */
function validate() {
  const problems = [];
  const seen = new Map();
  for (const [ent, ports] of Object.entries(allPorts())) {
    for (const [pf, p] of Object.entries(ports)) {
      if (seen.has(p)) problems.push('端口 ' + p + ' 被 ' + seen.get(p) + ' 与 ' + ent + '/' + pf + ' 同时占用');
      else seen.set(p, ent + '/' + pf);
      const rl = reservedLabel(p);
      if (rl) problems.push(ent + '/' + pf + ' 落在保留端口 ' + p + '（' + rl + '）');
    }
  }
  // band 的**全部目的**就是「本空间端口集合与未加 band 的那套零交集」。
  // band 太小时做不到，而那是**静默**重叠（两个空间各起各的，直到端口被占才发现）。
  // 这里能自证的部分：加了 band 的保留端口，不得再落回基号保留表里。
  if (BAND !== 0) {
    for (const p of Object.keys(reservedPorts()).map(Number)) {
      if (RESERVED[p]) problems.push('band=' + BAND + ' 后保留端口 ' + p + ' 与基号保留端口 ' + p + ' 重叠 ⇒ band 太小（服务端口跨度约 9222-9877，建议 ≥1000）');
    }
  }
  return problems;
}

module.exports = {
  portFor, offsetOf, portsOf, allPorts, validate, reload, load, STRIDE, RESERVED,
  // 0922 M1 新增
  band, banded, svcPort, publishCenterPort, reservedPorts, reservedLabel, SVC_BASE,
};
