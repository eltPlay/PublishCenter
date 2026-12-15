#!/usr/bin/env node
// lib/platform-status.js —— 平台后台「当前状态」探针（1119 新增）
//
// 解决什么：9876「发布进度」过去只有发布回执（done/failed）与回执里的链接。
//   「这篇在平台后台到底是通过了、还在审、还是被限流不公开」只能由会话里跑脚本再读给人听。
//   本模块把「读后台列表 → 按标题对上 → 归一成状态」做成一条可被 9876 子进程调用的探针：
//     9876 → scripts/platform-status.js <企业> <平台> --json → 本模块 → 平台后台列表接口
//
// 统一输出（stdout 纯 JSON，--json 模式下所有日志走 stderr）：
//   { ok, ent, platform, fetchedAt, rows: [{ title, status, statusText, url, time, pv, raw }], error }
//   status 枚举：published / pending / unpublic / rejected / draft / deleted / unknown
//
// 平台适配器边界：
//   - 只读列表接口，不发布、不改稿（用户 1119 定的用途＝看一眼状态，不是操作后台）。
//   - 每个平台的请求模板都取自该平台自己的页面（先让页面发一次，捕获真实 URL 再翻页）——
//     手拼 URL 少参数会静默返回空列表（头条 0917 / 搜狐 0917 各踩过一次）。
//   - 实例不在线时按发布链路同一套端口/profile/无头策略自拉（driver.ensureChrome）；查完只关
//     自己新建的那张页，不动人工正开着的窗口（watch 心跳因此不拦查询）。
//
// 与发布互斥（硬约束，别放宽）：该企业×平台有发布心跳或发布锁时直接拒绝——查询要导航后台页，
//   和正在填表发布的页面抢同一个实例会打断发布。判据与 open-platform.js 一致。
//
// 用法：
//   node publish-pipeline/scripts/platform-status.js <企业> <平台> [--json]
//   退出码：0 成功；2 连不上/拉不起实例；3 该平台未接入或抓取失败；4 该平台正在发布/窗口保活
//   自测：node publish-pipeline/scripts/platform-status.js --selftest

const path = require('path');
const fs = require('fs');
const ROOT = path.dirname(__dirname);   // publish-pipeline/
const WS = path.dirname(ROOT);

const { chromium } = require('./wsroot').requirePlaywright();
const ports = require('../auth-manager/ports');
const store = require('../auth-manager/store');
const driver = require('./driver');
const publock = require('./publock');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const firstLine = (e) => String((e && e.message) || e || '').split('\n')[0].slice(0, 160);

// ---------- 归一化（纯函数，--selftest 直接测） ----------

const STATUS_TEXT = {
  published: '已发布',
  pending: '审核中',
  unpublic: '未公开',
  rejected: '未通过',
  draft: '草稿',
  deleted: '已删除',
  unknown: '状态未知'
};

/** 标题匹配键：去空白/标点、截 24 字。后台与批次里的标题常有全角空格/书名号差异。 */
function normTitle(s) {
  return String(s == null ? '' : s)
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：""''《》【】·,.!?;:"'()<>[\]|/\\\-—_]/g, '')
    .toLowerCase()
    .slice(0, 24);
}

/** 在后台列表里按标题找这篇；同标题多篇取时间最新的一条。找不到返回 null。 */
function matchRow(rows, title) {
  const key = normTitle(title);
  if (!key) return null;
  const hits = (rows || []).filter((r) => {
    const k = normTitle(r && r.title);
    return k && (k === key || (key.length >= 8 && k.startsWith(key.slice(0, 16))) || (k.length >= 8 && key.startsWith(k.slice(0, 16))));
  });
  if (!hits.length) return null;
  return hits.sort((a, b) => Number(b.time || 0) - Number(a.time || 0))[0];
}

/** 头条 visibilityLevel 三档：≤1 审核未出 / ≤15 限流不公开 / >15 公开（判据取自 0924 实测）。 */
function toutiaoVerdict(vis) {
  const v = Number(vis);
  if (!Number.isFinite(v)) return 'published';
  if (v <= 1) return 'pending';
  if (v <= 15) return 'unpublic';
  return 'published';
}

/**
 * 搜狐：**按请求的列表筛选**判状态，不解读行内 status 数值（1119 实测，别再猜）。
 * 判据＝点页签时页面自己发的请求（示例企业A账号实测 7 个页签逐个捕获）：
 *   statusType=1 全部 / 2 已发布 / 4 审核中 / 7 未通过 / 6 草稿 / 5 定时发布 ；3 未在页签里出现（不取）
 * 交叉验证：全部 346 = 已发布 317 + 未通过 29（审核中/草稿/定时均为 0）⇒ 并集等于全部。
 * ⚠ 旧注释「statusType=1 已发布、空串=全部」已证伪：空串被接口拒（HTTP 400「应为1~7」），
 *   手拼 accountId=null 会返回 HTML 404 页 → 适配器报 Unexpected token '<'（1119 的失败点）。
 */
const SOHU_STATUS_TYPE = { 2: 'published', 4: 'pending', 7: 'rejected', 6: 'draft', 5: 'pending' };
const SOHU_STATUS_TYPE_TEXT = { 2: '已发布', 4: '审核中', 7: '未通过', 6: '草稿', 5: '定时发布' };

/** statusType → 统一 status（纯函数，selftest 直接测） */
function mapSohuStatus(v) {
  return SOHU_STATUS_TYPE[Number(v)] || 'unknown';
}

/** 百家号「全部」列表里的 status：已发布实测 'publish'；其余按语义兜底，未命中落 unknown 并保留原值。 */
function mapBaijiahaoStatus(v) {
  const s = String(v || '').toLowerCase();
  if (s === 'publish' || s === 'published') return 'published';
  if (s === 'draft') return 'draft';
  if (/(audit|review|verify|check)/.test(s)) return 'pending';
  if (/(reject|deny|refuse)/.test(s)) return 'rejected';
  if (/(delete|remove)/.test(s)) return 'deleted';
  return 'unknown';
}

// ---------- 平台适配器（每个只负责：导航 + 调列表接口 + 归一 rows） ----------

async function collectToutiao(page) {
  let tpl = null;
  page.on('request', (r) => { if (!tpl && /mp_provider\/v1/.test(r.url())) tpl = r.url(); });
  await page.goto('https://mp.toutiao.com/profile_v4/graphic/articles', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(7000);
  if (!tpl) {
    await page.goto('https://mp.toutiao.com/profile_v4/graphic/articles', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(8000);
  }
  if (!tpl) throw new Error('拿不到头条列表接口模板（页面没发 mp_provider/v1 请求；登录态可能已掉）');
  const raw = await page.evaluate(async ({ tpl }) => {
    const out = [];
    for (let i = 0; i < 3; i++) {
      const u = tpl.replace(/([?&]offset=)\d+/, '$1' + (i * 10));
      let j = null;
      try {
        j = await (await fetch(u, { credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } })).json();
      } catch (e) { break; }
      const list = ((j && j.data) || []).map((d) => (d.assembleCell && d.assembleCell.itemCell)).filter(Boolean);
      if (!list.length) break;
      for (const c of list) {
        const b = c.articleBase || {};
        const cnt = c.itemCounter || {};
        out.push({
          title: b.title || (c.richContentInfo && c.richContentInfo.titleRichSpan) || '',
          id: b.gidStr || String(b.groupID || ''),
          visibilityLevel: b.visibilityLevel,
          reviewStatus: c.reviewInfo ? c.reviewInfo.status : null,
          showCount: cnt.showCount === undefined ? null : cnt.showCount,
          publishTime: b.publishTime || b.createTime || 0
        });
      }
      if (list.length < 10) break;
      await new Promise((r) => setTimeout(r, 1200));
    }
    return out;
  }, { tpl });
  return raw.map((r) => {
    const status = toutiaoVerdict(r.visibilityLevel);
    return {
      title: r.title,
      status,
      statusText: status === 'pending' ? '审核未出' : (status === 'unpublic' ? '限流不公开' : '已公开'),
      url: r.id ? 'https://www.toutiao.com/article/' + r.id + '/' : '',
      time: Number(r.publishTime || 0) * 1000,
      pv: r.showCount,
      raw: { visibilityLevel: r.visibilityLevel, reviewStatus: r.reviewStatus }
    };
  });
}

async function collectSohu(page) {
  await page.goto('https://mp.sohu.com/mpfe/v4/contentManagement/first/page', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(5000);
  const out = await page.evaluate(async ({ types }) => {
    // 列表接口要带客户端设备头，否则返回空列表（0917 实测：不带 dv-id/sp-cm 时 data.news=[]）。
    // dv-id 真身：示例企业E号在 sessionStorage，示例企业A号在 localStorage 的 preview-dv-id —— 逐个取非空值即可，
    // 不再限定 32 位 hex（1119 实测：限定后可能取空，而接口会静默回 HTML 404）。
    const cands = [localStorage.getItem('dv-id'), localStorage.getItem('preview-dv-id'), sessionStorage.getItem('dv-id')];
    const dv = cands.find((v) => v && /^[0-9a-f]{32}$/i.test(v)) || cands.find(Boolean) || '';
    const mpcv = (document.cookie.match(/mp-cv=([^;]+)/) || [])[1] || '';
    const H = { 'X-Requested-With': 'XMLHttpRequest', 'dv-id': dv, 'sp-cm': mpcv };
    const acc = await (await fetch('https://mp.sohu.com/mpbp/bp/account/list?_=' + Date.now(), { headers: H, credentials: 'include' })).json();
    // 1119：账号结构是 data.data[].accountInfoVMList[]（旧代码只读 accounts[]，取不到就拼 accountId=null）
    let accountId = null;
    try {
      for (const g of acc.data.data) {
        const a = (g.accountInfoVMList || [])[0] || (g.accounts || [])[0];
        if (a && a.id) { accountId = a.id; break; }
      }
    } catch (e) {}
    if (!accountId) return { ok: false, note: '拿不到 accountId（登录态可能已掉）' };
    const rows = [];
    for (const st of types) {
      // 已发布（2）翻得多一些：日更企业一两周就有 100+ 篇，查旧稿时前 60 条不够（1119 示例企业A实测 317 篇已发布）
      const maxPage = st === 2 ? 8 : 3;
      for (let pno = 1; pno <= maxPage; pno++) {
        const u = 'https://mp.sohu.com/mpbp/bp/news/v4/users/news?psize=20&newsType=0&statusType=' + st
          + '&columnId=&pno=' + pno + '&streamId=&accountId=' + accountId + '&_=' + Date.now();
        const j = await (await fetch(u, { headers: H, credentials: 'include' })).json();
        const list = (j.data && j.data.news) || [];
        for (const n of list) rows.push({ st, title: n.title, id: n.id, userId: n.userId, status: n.status, auditStatus: n.auditStatus, rejectReason: n.rejectReason, pv: n.pv, time: n.publishTime || n.postTime || n.createTime || 0 });
        if (list.length < 20) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    return { ok: true, rows };
  }, { types: Object.keys(SOHU_STATUS_TYPE).map(Number) });
  if (!out.ok) throw new Error(out.note || '搜狐后台列表取不到');
  const seen = new Set();
  const rows = [];
  for (const r of out.rows) {
    if (r.id && seen.has(r.id)) continue;   // 同稿可能同时出现在多个筛选里（如已发布+定时），按 id 去重
    if (r.id) seen.add(r.id);
    const status = mapSohuStatus(r.st);
    rows.push({
      title: r.title,
      status,
      statusText: SOHU_STATUS_TYPE_TEXT[r.st] || STATUS_TEXT[status],
      url: r.id ? 'https://www.sohu.com/a/' + r.id + '_' + r.userId : '',
      time: Number(r.time || 0) || null,
      pv: r.pv,
      raw: { statusType: r.st, status: r.status, auditStatus: r.auditStatus, rejectReason: r.rejectReason || '' }
    });
  }
  return rows;
}

async function collectBaijiahao(page) {
  const LIST_PAGE = 'https://baijiahao.baidu.com/builder/rc/content?type=news';
  let tpl = null;
  page.on('request', (r) => { if (!tpl && /pcui\/article\/lists/.test(r.url())) tpl = r.url(); });
  await page.goto(LIST_PAGE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(6000);
  if (!tpl) throw new Error('没捕获到百家号 article/lists 请求（登录态可能已掉）');
  // 1119 实测（示例企业B）：页签＝列表接口的 `collection` 参数——
  //   已发布 collection=publish（行 status='publish' 已实测）/ 未通过 rejected / 草稿 draft；
  //   没有「审核中」页签，审核中的稿子只在「全部」里出现（status 非 publish，故仍走 mapBaijiahaoStatus 兜底）。
  //   旧实现只翻 `type=news&collection=`（全部）且只取 3 页，看不到未通过/草稿，也无法区分它们。
  const rows = [];
  const seen = new Set();
  const collections = ['publish', 'rejected', 'draft', ''];   // 具体筛选先取（状态语义最准），'全部'放最后只补漏
  for (const col of collections) {
    const maxPage = col === 'publish' ? 8 : 4;
    for (let p = 1; p <= maxPage; p++) {
      const u = new URL(tpl);
      u.searchParams.set('type', 'news');
      u.searchParams.set('collection', col);
      u.searchParams.set('currentPage', String(p));
      u.searchParams.set('pageSize', '20');
      const j = await page.evaluate((u) => fetch(u, { credentials: 'include' }).then((r) => r.json()), u.toString()).catch(() => null);
      const list = (j && j.data && j.data.list) || [];
      if (!list.length) break;
      for (const it of list) {
        const id = it.article_id || '';
        const key = id || ('t:' + it.title);
        if (seen.has(key)) continue;
        seen.add(key);
        const status = col === 'publish' ? 'published' : (col === 'rejected' ? 'rejected' : (col === 'draft' ? 'draft' : mapBaijiahaoStatus(it.status)));
        rows.push({
          title: it.title || '',
          status,
          statusText: col === 'publish' ? '已发布' : (col === 'rejected' ? '未通过' : (col === 'draft' ? '草稿' : null)),
          id,
          read: it.read_amount,
          publishTime: it.publish_time || '',
          col: col || 'all',
          rawStatus: it.status
        });
      }
      if (list.length < 20) break;
      await sleep(400);
    }
  }
  return rows.map((r) => {
    const status = r.status || 'unknown';
    return {
      title: r.title,
      status,
      statusText: r.statusText || STATUS_TEXT[status],
      url: r.id ? 'https://baijiahao.baidu.com/s?id=' + r.id : '',
      time: r.publishTime ? Date.parse(String(r.publishTime).replace(' ', 'T')) || null : null,
      pv: r.read,
      raw: { collection: r.col, status: r.rawStatus }
    };
  });
}

/** 顺企列表行文本 → 状态（1119 实读：`✓ 已通过` / `审核中` / `未通过` / `草稿` 直接写在状态单元格里） */
function mapShunqiStatus(text) {
  const s = String(text || '');
  if (/已通过|审核通过/.test(s)) return 'published';
  if (/未通过|不通过|驳回|审核未通过/.test(s)) return 'rejected';
  if (/草稿/.test(s)) return 'draft';
  if (/审核中|待审核|待审/.test(s)) return 'pending';
  return 'unknown';
}

// 顺企：产品列表 + 新闻列表两个 tab，行内直接写着状态（`✓ 已通过` / `审核中` / `未通过` / `草稿`）。
// 1119 实读结构（示例企业E号）：TR 的 cells[2]=标题+分类、cells[4]=状态、cells[5]=发布/更新时间 + `ID: N`；
//   公开链接在行内第一个指向 *.11467.com 的 a（https://<站>.11467.com/info/<id>.htm）。
// ⚠ 顺企免登录也能打开会员中心，但**后台列表**要登录态；未登录时抓不到 `/ID:\s*\d+/` 行 → 报空。
async function collectShunqi(page) {
  const lists = [
    ['product', 'https://cp.11467.com/home/product/index'],
    ['news', 'https://cp.11467.com/home/personal/news']
  ];
  const out = [];
  for (const [kind, url] of lists) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(4000);
    const rows = await page.evaluate(() => Array.from(document.querySelectorAll('tr,li'))
      .filter((e) => e.innerText && /ID:\s*\d+/.test(e.innerText))
      .map((e) => {
        const t = e.innerText.replace(/\s+/g, ' ').trim();
        const cells = Array.from(e.children).map((c) => (c.innerText || '').replace(/\s+/g, ' ').trim());
        const anchors = Array.from(e.querySelectorAll('a'));
        const titleLink = anchors
          .map((a) => ({ txt: (a.innerText || '').trim(), href: a.href }))
          .filter((x) => x.txt && !/^(编辑|修改|刷新|删除|复制|预览)$/.test(x.txt))
          .sort((a, b) => b.txt.length - a.txt.length)[0] || { txt: '', href: '' };
        const statusCell = cells.find((c) => /已通过|审核中|未通过|草稿/.test(c)) || '';
        const ext = anchors.map((a) => a.href).filter((h) => /^https?:\/\//.test(h) && !/cp\.11467\.com/.test(h))[0] || '';
        return { text: t.slice(0, 300), title: titleLink.txt, id: ((t.match(/ID:\s*(\d+)/) || [])[1] || ''), statusCell, ext };
      })
      .filter((r) => r.id));
    for (const r of rows) {
      const status = mapShunqiStatus(r.statusCell || r.text);
      out.push({
        title: r.title,
        status,
        statusText: status === 'published' ? '已通过' : (status === 'rejected' ? '未通过' : (status === 'draft' ? '草稿' : (status === 'pending' ? '审核中' : '状态未知'))),
        url: r.ext,
        time: (function () { const m = r.text.match(/发布(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/); return m ? (Date.parse(m[1].replace(' ', 'T')) || null) : null; })(),
        pv: null,
        raw: { kind, id: r.id, statusCell: r.statusCell }
      });
    }
  }
  return out;
}

// 公众号：草稿箱 + 发表记录（两条都是后台自己的接口，token 现取）。
// 1119 实测（示例企业A）：token 在首页 URL；草稿 `/cgi-bin/appmsg?action=list_ex` 返回 app_msg_list；
//   发表 `/cgi-bin/appmsgpublish?sub=list` 是**两层字符串套 JSON**（publish_page → publish_list →
//   publish_info → appmsg_info[]），少解析一层就是一条都取不到（0916 实测定论，见 fetch-weixin-published-links.js）。
async function collectWeixin(page) {
  await page.goto('https://mp.weixin.qq.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(3000);
  const out = await page.evaluate(async () => {
    const token = (location.href.match(/token=(\d+)/) || [])[1] || '';
    if (!token) return { err: '拿不到 token（登录态可能已掉；请到授权中心重新授权）', url: location.href.slice(0, 120) };
    const get = async (u) => { const t = await (await fetch(u, { credentials: 'include' })).text(); try { return JSON.parse(t); } catch (e) { return { __notJson: t.slice(0, 120) }; } };
    const draftsJ = await get('https://mp.weixin.qq.com/cgi-bin/appmsg?action=list_ex&begin=0&count=50&query=&token=' + token + '&lang=zh_CN&f=json');
    const pubJ = await get('https://mp.weixin.qq.com/cgi-bin/appmsgpublish?sub=list&search_field=null&begin=0&count=50&token=' + token + '&lang=zh_CN&f=json&ajax=1');
    let pp = pubJ.publish_page;
    if (typeof pp === 'string') { try { pp = JSON.parse(pp); } catch (e) { pp = null; } }
    const drafts = (draftsJ.app_msg_list || []).map((d) => ({
      title: d.title || '', id: d.appmsgid || d.app_msg_id, time: Number(d.update_time || d.create_time || 0) * 1000, statusText: '草稿',
      raw: { status: d.status, audit: d.audit_status }
    }));
    const published = [];
    for (const it of (pp && pp.publish_list) || []) {
      let info = it.publish_info;
      if (typeof info === 'string') { try { info = JSON.parse(info); } catch (e) { continue; } }
      for (const a of (info && info.appmsg_info) || []) {
        published.push({
          title: a.title || '',
          url: a.content_url ? String(a.content_url).replace(/\\\//g, '/') : '',
          id: a.appmsgid,
          time: Number((info.sent_info && info.sent_info.time) || 0) * 1000,
          statusText: '已群发',
          raw: { sentSucc: info.sent_status && info.sent_status.succ, isDeleted: a.is_deleted }
        });
      }
    }
    return { err: null, drafts, published, total: pp && pp.total_count, baseResp: draftsJ.base_resp };
  });
  if (out.err) throw new Error(out.err);
  if (out.baseResp && out.baseResp.ret && out.baseResp.ret !== 0) throw new Error('草稿箱接口报错（token 可能失效）：' + JSON.stringify(out.baseResp).slice(0, 120));
  const rows = [];
  for (const d of out.drafts) rows.push({ title: d.title, status: 'draft', statusText: d.statusText, url: '', time: d.time || null, pv: null, raw: { source: 'draft', ...d.raw } });
  for (const p of out.published) rows.push({ title: p.title, status: p.raw && p.raw.isDeleted ? 'deleted' : 'published', statusText: p.statusText, url: p.url, time: p.time || null, pv: null, raw: { source: 'publish', ...p.raw } });
  return rows;
}

// 快手：作品管理页自己 POST `rest/cp/works/v2/video/pc/photo/list`，筛选在 JSON body 里，
//   **且 body 参与 `__NS_sig3` 签名**（1119 实测：把 queryType 从 0 改成 1 重放 → result=500002「请稍后重试」）。
//   所以不重放请求，改为**点页签 + 直接读页面自己那次响应的 JSON**（queryType 1=已发布 / 2=待发布 / 3=未通过，
//   逐个点页签实测过）。行字段 title / workId / uploadTime(ms) / playCount；状态按当前页签判，不解读数字字段。
async function collectKuaishou(page) {
  await page.goto('https://cp.kuaishou.com/article/manage/video', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(7000);
  const rows = [];
  for (const [label, status] of [['已发布', 'published'], ['待发布', 'pending'], ['未通过', 'rejected']]) {
    let captured = null;
    const onRes = async (res) => {
      if (captured) return;
      try {
        if (res.request().method() !== 'POST' || !/photo\/list/.test(res.url())) return;
        captured = await res.json();
      } catch (e) {}
    };
    page.on('response', onRes);
    const clicked = await page.evaluate((label) => {
      const els = Array.from(document.querySelectorAll('div,span,li,a,button'));
      const el = els.find((e) => e.children.length === 0 && (e.textContent || '').trim().replace(/\s*\d+$/, '') === label);
      if (!el) return false;
      (el.closest('li') || el).click();
      return true;
    }, label).catch(() => false);
    if (!clicked) { page.off('response', onRes); continue; }
    for (let i = 0; i < 20 && !captured; i++) await sleep(400);
    page.off('response', onRes);
    const list = (captured && captured.data && (captured.data.list || captured.data.feeds)) || [];
    for (const it of list) {
      rows.push({
        title: String(it.title || '').split('\n')[0],
        status,
        statusText: label,
        url: '',
        time: Number(it.uploadTime || 0) || null,
        pv: it.playCount == null ? null : Number(it.playCount),
        raw: { tab: label, workId: it.workId, judgementStatus: it.judgementStatus, publishStatus: it.publishStatus, photoStatus: it.photoStatus }
      });
    }
  }
  return rows;
}

// B站：图文稿件列表 `member.bilibili.com/x/web/archives`，status 参数就是页签（1119 逐个点页签实测）：
//   已发布=pubed / 未通过=not_pubed / 进行中=is_pubing / 全部=三者逗号连接。
// 行结构是 `{ Archive:{title,aid,bvid,state,state_desc,ptime}, stat:{view} }` —— 标题在 Archive 里，别在顶层找。
// ⚠ 公开链接用 cvid（投稿接口返回的那个 id），列表里只有 aid/bvid，映射不上 ⇒ url 留空，别拼假链接。
async function collectBilibili(page) {
  let tpl = null;
  page.on('request', (r) => { if (!tpl && /\/x\/web\/archives/.test(r.url())) tpl = r.url(); });
  await page.goto('https://member.bilibili.com/platform/upload-manager/article', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(7000);
  if (!tpl) throw new Error('没捕获到 B站稿件列表请求（登录态可能已掉）');
  const rows = [];
  for (const [st, label, status, maxPage] of [['pubed', '已发布', 'published', 5], ['not_pubed', '未通过', 'rejected', 2], ['is_pubing', '审核中', 'pending', 1]]) {
    for (let pn = 1; pn <= maxPage; pn++) {
      const u = tpl.replace(/status=[^&]+/, 'status=' + st).replace(/pn=\d+/, 'pn=' + pn).replace(/ps=\d+/, 'ps=20');
      const j = await page.evaluate((u) => fetch(u, { credentials: 'include' }).then((r) => r.json()).catch(() => null), u).catch(() => null);
      const list = (j && j.data && (j.data.arc_audits || j.data.archives || j.data.list)) || [];
      if (!list.length) break;
      for (const it of list) {
        const a = it.Archive || it;
        rows.push({
          title: a.title || '',
          status,
          statusText: label,
          url: '',
          time: Number(a.ptime || a.ctime || 0) * 1000 || null,
          pv: it.stat && it.stat.view != null ? Number(it.stat.view) : null,
          raw: { statusParam: st, state: a.state, state_desc: a.state_desc, aid: a.aid, bvid: a.bvid }
        });
      }
      if (list.length < 20) break;
      await sleep(600);
    }
  }
  return rows;
}

// 微博：本人微博列表 `weibo.com/ajax/statuses/mymblog?uid=&page=`（1119 实测 示例企业A号 97 条）。
// uid 从 `/ajax/statuses/config?type=uid` 取（返回 data 就是 uid 字符串，不是对象——0910 适配器同源）。
// 微博没有草稿/审核概念：发出去就是公开可见，故统一 published（真正的风控拦在发布那一刻，见平台定论册）。
async function collectWeibo(page) {
  await page.goto('https://weibo.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(4000);
  const uid = await page.evaluate(() => fetch('https://weibo.com/ajax/statuses/config?type=uid', { credentials: 'include' })
    .then((r) => r.json()).then((j) => (j && j.data && ((typeof j.data === 'string' && j.data) || j.data.uid || j.data.id)) || '').catch(() => ''));
  if (!uid) throw new Error('拿不到微博 uid（登录态可能已掉）');
  const rows = [];
  for (let pg = 1; pg <= 3; pg++) {
    const j = await page.evaluate(async ({ uid, pg }) => {
      const r = await fetch('https://weibo.com/ajax/statuses/mymblog?uid=' + uid + '&page=' + pg + '&feature=0', { credentials: 'include' });
      return r.json().catch(() => null);
    }, { uid, pg }).catch(() => null);
    const list = (j && j.data && j.data.list) || [];
    if (!list.length) break;
    for (const it of list) {
      const id = it.mblogid || it.idstr || it.mid;
      rows.push({
        title: String(it.text_raw || it.text || '').replace(/\s+/g, ' ').slice(0, 80),
        status: 'published',
        statusText: '已发布',
        url: id ? 'https://weibo.com/' + uid + '/' + id : '',
        time: it.created_at ? (Date.parse(it.created_at) || null) : null,
        pv: it.reads_count == null ? null : Number(it.reads_count),
        raw: { idstr: it.idstr, visible: it.visible }
      });
    }
    if (list.length < 20) break;
    await sleep(600);
  }
  return rows;
}

// CSDN：内容管理页自己取 `bizapi.csdn.net/blog/phoenix/console/v1/article/list?status=all_v3&pageSize=20`。
//   bizapi 每次请求都带签名头，**换参数重放拿不到数据**（1119 实测：直接 fetch 只回 message）；
//   点「已发布/草稿箱」页签在本实例里也不发新请求（Vue 路由点击不触发）⇒ 只读页面最初那一页（20 条最新）。
//   行 status：'1' = 已发布（实测）；其它码未校准 ⇒ 标「状态未知」，原值放 raw。别猜。
async function collectCsdn(page) {
  let captured = null;
  const onRes = async (res) => {
    if (captured) return;
    try { if (/article\/list/.test(res.url())) captured = await res.json(); } catch (e) {}
  };
  page.on('response', onRes);
  await page.goto('https://mp.csdn.net/mp_blog/manage/article', { waitUntil: 'domcontentloaded', timeout: 60000 });
  for (let i = 0; i < 30 && !captured; i++) await sleep(500);
  page.off('response', onRes);
  if (!captured) throw new Error('没拿到 CSDN 文章列表响应（登录态可能已掉）');
  const d = captured.data || {};
  const list = d.list || d.records || d.articleList || [];
  return list.map((it) => {
    const id = String(it.articleId || '');
    const status = String(it.status) === '1' ? 'published' : 'unknown';
    return {
      title: it.title || '',
      status,
      statusText: status === 'published' ? '已发布' : ('状态未知（' + String(it.status) + '）'),
      url: id ? 'https://blog.csdn.net/' + (it.username || '') + '/article/details/' + id : '',
      time: it.postTime ? (Date.parse(String(it.postTime).replace(' ', 'T')) || null) : null,
      pv: it.viewCount == null ? null : Number(it.viewCount),
      raw: { status: it.status, articleId: id }
    };
  });
}

const ADAPTERS = {
  toutiao: { label: '今日头条', collect: collectToutiao, home: 'https://mp.toutiao.com/profile_v4/graphic/articles' },
  sohu: { label: '搜狐号', collect: collectSohu, home: 'https://mp.sohu.com/mpfe/v4/contentManagement/first/page' },
  baijiahao: { label: '百家号', collect: collectBaijiahao, home: 'https://baijiahao.baidu.com/builder/rc/content?type=news' },
  weixin: { label: '微信公众号', collect: collectWeixin, home: 'https://mp.weixin.qq.com/' },
  shunqi: { label: '顺企网', collect: collectShunqi, home: 'https://cp.11467.com/home/product/index' },
  kuaishou: { label: '快手', collect: collectKuaishou, home: 'https://cp.kuaishou.com/article/manage/video' },
  bilibili: { label: '哔哩哔哩', collect: collectBilibili, home: 'https://member.bilibili.com/platform/upload-manager/article' },
  weibo: { label: '微博', collect: collectWeibo, home: 'https://weibo.com/' },
  csdn: { label: 'CSDN', collect: collectCsdn, home: 'https://mp.csdn.net/mp_blog/manage/article' }
};

// ---------- 实例与互斥 ----------

function loadAppConfig() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
}

function headlessForPlatform(cfg, pname) {
  const pf = (cfg && cfg.platforms && cfg.platforms[pname]) || {};
  return pf.headless !== undefined ? !!pf.headless : !!(cfg && cfg.headless);
}

function pcfgFor(ent, platform, port) {
  const cfg = loadAppConfig();
  const pf = (cfg.platforms && cfg.platforms[platform]) || {};
  return Object.assign({ name: platform }, pf, {
    chromePath: cfg.chromePath,
    browser: pf.browser || cfg.browser,
    enterprise: ent,
    profileDir: store.profileDir(ent, platform),
    port
  });
}

/** 发布互斥：发布心跳（含篇间休息）或发布锁存在 → 返回原因；否则 null。 */
function busyReason(ent, platform) {
  const pdir = store.profileDir(ent, platform);
  if (driver.isPublishing(pdir)) {
    const hb = driver.readPublishing(pdir) || {};
    const src = String(hb.src || 'publish');
    // 1119：watch / watch-auto ＝ open-platform 的「窗口保活」（人在看后台），不是正在填表发布。
    // 查询只开**新标签**读列表、不关他的页（probe 的收尾只收自己建的那张），所以放行；
    // 发布类心跳（src=publish，含缺 src 的旧格式）一律拒绝——抢实例会打断正在填的表。
    if (!/^watch/.test(src)) return '该平台有发布心跳（来源 ' + src + '，正在发布或篇间休息）';
  }
  const lock = publock.list().find((l) => l.ent === ent && l.platform === platform);
  if (lock) return '该平台发布锁被占用（来源 ' + (lock.source || '?') + '）';
  return null;
}

async function connectOrLaunch(ent, platform, port, log) {
  try {
    return { browser: await chromium.connectOverCDP('http://127.0.0.1:' + port), launched: false };
  } catch (e1) {
    log('  实例不在（' + firstLine(e1) + '）→ 自拉无头实例');
    const cfg = loadAppConfig();
    const pcfg = pcfgFor(ent, platform, port);
    const hl = headlessForPlatform(cfg, platform);
    try { driver.ensureChrome(pcfg, { headless: hl, startMinimized: true }); }
    catch (e2) { throw new Error('自拉失败：' + firstLine(e2) + '｜原始：' + firstLine(e1)); }
    let up = false;
    for (let i = 0; i < 20; i++) { if (driver.probe(port)) { up = true; break; } await sleep(1500); }
    if (!up) throw new Error('自拉后端口 30 秒内未就绪｜原始：' + firstLine(e1));
    try { return { browser: await chromium.connectOverCDP('http://127.0.0.1:' + port), launched: true }; }
    catch (e3) { throw new Error('自拉后仍连不上：' + firstLine(e3)); }
  }
}

/**
 * 查一个企业×平台的后台状态。
 * @returns {Promise<{ok:boolean, ent, platform, fetchedAt, rows?:Array, error?:string, code?:number}>}
 *   code: 2 连不上 / 3 未接入或抓取失败 / 4 正在发布
 */
async function probe(ent, platform, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const adapter = ADAPTERS[platform];
  const base = { ok: false, ent, platform, fetchedAt: Date.now() };
  if (!adapter) return Object.assign(base, { code: 3, error: '该平台后台状态尚未接入（先点「看后台」人工查看）' });
  if (!store.loadEnterprises().list.includes(ent)) return Object.assign(base, { code: 3, error: '未知企业：' + ent });
  const busy = busyReason(ent, platform);
  if (busy) return Object.assign(base, { code: 4, error: busy + '，等结束后再查' });
  const port = ports.portFor(ent, platform);
  if (!port) return Object.assign(base, { code: 3, error: '取不到该企业×平台的 CDP 端口（auth-manager/ports.js）' });

  let browser = null;
  let ctx = null;
  try {
    const res = await connectOrLaunch(ent, platform, port, log);
    browser = res.browser;
    if (res.launched) log('  ✅ 已自拉实例（:' + port + '）');
    ctx = browser.contexts()[0] || (await browser.newContext());
    const page = await ctx.newPage();
    // 监听必须在导航前挂（头条/百家号的列表请求由页面自己发出，晚挂就抓不到模板）
    let rows;
    try {
      rows = await adapter.collect(page);
    } finally {
      // ⚠ 只收自己建的那张页：用户可能正开着该平台窗口（watch 心跳），closeWorkPages 会把
      //   他正在看的页一起关掉。零页会让 Chrome 整体退出 → 只剩这张时导航到空白页保活。
      try {
        if (ctx.pages().length > 1) await page.close();
        else await page.goto('about:blank').catch(() => {});
      } catch (e) {}
    }
    return Object.assign(base, {
      ok: true,
      fetchedAt: Date.now(),
      adapter: adapter.label,
      rows: (rows || []).map((r) => Object.assign({ statusText: STATUS_TEXT[r.status] || STATUS_TEXT.unknown }, r)),
      error: null
    });
  } catch (e) {
    return Object.assign(base, { code: 3, error: firstLine(e) });
  } finally {
    try { if (browser) await browser.close(); } catch (e) {}   // 只断 CDP，不杀实例
    // 1208：状态探针「自拉」的实例由本进程负责关（只关自己拉起的；别人已开的实例不记也不动）
    try { await driver.recycleLaunched(log); } catch (e) {}
  }
}

// ---------- CLI ----------
async function selftest() {
  let fail = 0, n = 0;
  const ok = (name, got, want) => {
    n++;
    if (JSON.stringify(got) === JSON.stringify(want)) return;
    fail++;
    console.log('  ✗ ' + name + ' —— 期望 ' + JSON.stringify(want) + '，实得 ' + JSON.stringify(got));
  };
  ok('normTitle 去空白与标点', normTitle('  同 标题：《A》  '), '同标题a');
  ok('normTitle 截 24 字', normTitle('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'), '一二三四五六七八九十一二三四五六七八九十一二三四');
  ok('matchRow 全角/半角差异能对上', matchRow([{ title: '同一 标题', time: 1 }], '同一标题') !== null, true);
  ok('matchRow 标题差太多不误配', matchRow([{ title: '完全不同的一篇文章' }], '这一篇是别的') === null, true);
  ok('matchRow 同标题取最新', matchRow([{ title: 'X标题', time: 1, mark: 'old' }, { title: 'X标题', time: 9, mark: 'new' }], 'X标题').mark, 'new');
  ok('头条 ≤1 审核未出', toutiaoVerdict(0), 'pending');
  ok('头条 1 审核未出', toutiaoVerdict(1), 'pending');
  ok('头条 15 限流不公开', toutiaoVerdict(15), 'unpublic');
  ok('头条 45 公开', toutiaoVerdict(45), 'published');
  ok('头条 字段缺失按公开（旧口径）', toutiaoVerdict(undefined), 'published');
  ok('搜狐 statusType=2 已发布', mapSohuStatus(2), 'published');
  ok('搜狐 statusType=4 审核中', mapSohuStatus(4), 'pending');
  ok('搜狐 statusType=7 未通过', mapSohuStatus(7), 'rejected');
  ok('搜狐 statusType=6 草稿', mapSohuStatus(6), 'draft');
  ok('搜狐 statusType=1（全部）不当作单篇状态', mapSohuStatus(1), 'unknown');
  ok('百家号 publish 已发布', mapBaijiahaoStatus('publish'), 'published');
  ok('百家号 audit 审核中', mapBaijiahaoStatus('audit'), 'pending');
  ok('顺企 已通过', mapShunqiStatus('✓ 已通过'), 'published');
  ok('顺企 审核中', mapShunqiStatus('审核中'), 'pending');
  ok('顺企 未通过', mapShunqiStatus('未通过'), 'rejected');
  ok('顺企 草稿', mapShunqiStatus('草稿'), 'draft');
  ok('未知状态不猜', mapBaijiahaoStatus('xyz'), 'unknown');
  ok('适配器表：9 个平台已接入', Object.keys(ADAPTERS).sort(), ['baijiahao', 'bilibili', 'csdn', 'kuaishou', 'shunqi', 'sohu', 'toutiao', 'weibo', 'weixin']);
  ok('每个适配器都有 collect 与 home', Object.values(ADAPTERS).every((a) => typeof a.collect === 'function' && /^https:/.test(a.home)), true);
  console.log(fail ? '\nFAIL：' + fail + '/' + n + ' 条不符' : '\nPASS：' + n + '/' + n + ' 全绿');
  process.exit(fail ? 1 : 0);
}

async function runCli() {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) return selftest();
  const asJson = argv.includes('--json');
  const args = argv.filter((a) => !a.startsWith('--'));
  const [ent, platform] = args;
  if (!ent || !platform) {
    console.error('用法：node publish-pipeline/scripts/platform-status.js <企业> <平台> [--json]');
    process.exit(2);
  }
  const log = (m) => (asJson ? console.error : console.log)(m);
  const r = await probe(ent, platform, { log });
  if (asJson) {
    process.stdout.write(JSON.stringify(r, null, 1) + '\n');
  } else {
    console.log(JSON.stringify(r, null, 1));   // 人工跑也先给结构化结果，便于贴回对话
  }
  process.exit(r.ok ? 0 : (r.code || 3));
}

if (require.main === module) runCli().catch((e) => { console.error(firstLine(e)); process.exit(3); });

module.exports = {
  probe, runCli, selftest, matchRow, normTitle, toutiaoVerdict, mapSohuStatus, mapBaijiahaoStatus, mapShunqiStatus,
  STATUS_TEXT, ADAPTERS, busyReason
};