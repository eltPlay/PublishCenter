// platforms/sohu.v4.js —— 搜狐号发布适配器 v4(API-based,替代 v3 填表)
// 思路源自 Wechatsync 开源 adapter:复用浏览器 Cookie 直接调搜狐官方 API
//   checkAuth:  GET  mp.sohu.com/mpbp/bp/account/list → 拿 accountId
//   保存草稿:   POST mp.sohu.com/mpbp/bp/news/v4/news/draft/v2?accountId=xx(JSON + dv-id/sp-cm 头)
//   正式发布:   POST mp.sohu.com/mpbp/bp/news/v4/news/publish/v2?accountId=xx(同 draft/v2 请求体)
//               (2026-08-28 编辑器实捕:发布面板需创作声明,接口体 creationStatement="0"=无需声明)
//   图片上传:   POST mp.sohu.com/commons/front/outerUpload/image/file(FormData → url)
// 优势:免「存草稿按钮撞定时发布」/「无需声明勾选」UI 操作
// 接口与 v3 一致:publish(page, item, cfg, log, outDir, opts),opts.draft !== false 即存草稿

const fs = require('fs');
const path = require('path');
const { interleaveImages, markdownToBlocksHtml } = require('../lib/helpers');
const { getCookies: cookiesOf } = require('../lib/adapter-kit');   // 0917 收编：同构工具唯一正本
const DOMAIN = 'mp.sohu.com';
const getCookies = (page) => cookiesOf(page, DOMAIN);

function genDeviceId() { let r = ''; const c = '0123456789abcdef'; for (let i = 0; i < 32; i++) r += c[Math.floor(Math.random() * c.length)]; return r; }

const HDRS = (cookieStr, extra = {}) => ({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  'Origin': 'https://mp.sohu.com',
  'Referer': 'https://mp.sohu.com/',
  'Cookie': cookieStr,
  ...extra
});

// 上传本地图片 → url
async function uploadImage(cookieStr, accountId, imgPath, log) {
  try {
    const buf = fs.readFileSync(imgPath);
    const ext = (path.extname(imgPath).slice(1).toLowerCase() || 'jpg');
    const mime = ext === 'png' ? 'image/png' : 'image/jpeg';
    const blob = new Blob([buf], { type: mime });
    const form = new FormData();
    form.append('file', blob, 'image.' + ext);
    form.append('accountId', String(accountId));
    const r = await fetch('https://mp.sohu.com/commons/front/outerUpload/image/file?accountId=' + accountId, { method: 'POST', headers: HDRS(cookieStr), body: form });
    const j = await r.json();
    if (j.url) { log('  图片已上传: ' + path.basename(imgPath)); return j.url; }
    log('  图片上传失败: ' + (j.msg || '')); return null;
  } catch (e) { log('  图片上传异常: ' + e.message.slice(0, 60)); return null; }
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  const draft = opts.draft !== false;
  log('搜狐 v4(API 模式,' + (draft ? '草稿' : '发布') + ')…');
  const cookieStr = await getCookies(page);
  log('拿到 Cookie,长度 ' + cookieStr.length);

  // 1. checkAuth + 拿 accountId
  const listRes = await fetch('https://mp.sohu.com/mpbp/bp/account/list?_=' + Date.now(), { method: 'GET', headers: HDRS(cookieStr) });
  const listJson = await listRes.json().catch(() => ({}));
  let account = null;
  if (listJson.code === 2000000 && listJson.data && listJson.data.data) {
    for (const group of listJson.data.data) { if (group.accounts && group.accounts.length) { account = group.accounts[0]; break; } }
  }
  if (!account) throw new Error('搜狐未登录: ' + JSON.stringify(listJson).slice(0, 150));
  const accountId = account.id;
  log('登录态有效: ' + account.nickName + ' (accountId=' + accountId + ')');

  // dv-id（0907 搜狐上线客户端设备授权机制）:draft/publish 接口校验 dv-id 头，未在服务端
  // 完成过短信验证的设备一律 code:1300 未授权客户端——随机值必挂，必须读浏览器 localStorage
  // 里搜狐自己的设备标识（在授权窗口完成短信验证后该 dv-id 即被服务端信任）
  let deviceId = genDeviceId();
  try {
    const dvid = await page.evaluate(() => {
      const hits = [localStorage.getItem('dv-id'), localStorage.getItem('preview-dv-id'), sessionStorage.getItem('dv-id')]
        .filter(v => v && /^[0-9a-f]{32}$/i.test(v));
      return hits[0] || null;
    }).catch(() => null);
    if (dvid) { deviceId = dvid; log('  dv-id(浏览器真实): ' + dvid.slice(0, 8) + '…'); }
    else log('  ⚠ 浏览器无 dv-id(需在授权窗口完成客户端短信验证),使用随机值(可能 1300)');
  } catch (e) {}
  // sp-cm 从 cookie mp-cv 取,否则生成
  const mpCv = (cookieStr.match(/mp-cv=([^;]+)/) || [])[1] || ('100-' + Date.now() + '-' + genDeviceId());

  // 2. 正文 HTML + 图片(按 <!--IMG:n--> 占位符穿插,无占位符则追加文末)
  // 1029 C11：与知乎/CSDN 对齐——html 优先，其次 markdown→blocks，最后才用纯文本；
  // 旧实现只认 item.html，markdown-only 批次会发空正文（且 content 兜底会拼出嵌套 <p>）。
  let content = item.html || (item.content ? markdownToBlocksHtml(item.content) : '');
  if (!String(content || '').trim()) throw new Error('搜狐号正文为空（item.html 与 item.content 都没提供）');
  // 搜狐号红线（0901 实测定论）：正文一律不带外链（含官网 URL），否则拒审或 publish 返回 success 却静默不入库。
  // 发布前自动剥离：<a> 链接标签、裸 http(s) 链接、以及残留的空「官网：」段落。
  content = content
    .replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/<p[^>]*>\s*(?:官网|官方网站|网址)\s*[:：]?\s*<\/p>/gi, '');
  if (item.images && item.images.length) {
    log('上传 ' + item.images.length + ' 张配图…');
    const tags = [];
    for (let i = 0; i < item.images.length; i++) {
      if (opts.cancel) throw new Error('用户取消');
      const url = await uploadImage(cookieStr, accountId, item.images[i], log);
      if (!url) continue;
      tags[i] = '<p><img src="' + url + '"></p>';
    }
    const before = content;
    content = interleaveImages(content, tags);
    if (!/<!--\s*IMG\d+\s*-->/.test(before) && tags.filter(Boolean).length) log('  无占位符，已按段落穿插 ' + tags.filter(Boolean).length + ' 张图');
  }

  // 3. 保存草稿(编辑器实捕同款请求体;封面必传否则发布校验不过)
  let coverUrl = '';
  if (item.cover && fs.existsSync(item.cover)) {
    log('上传封面…');
    coverUrl = await uploadImage(cookieStr, accountId, item.cover, log);
    if (coverUrl) coverUrl = coverUrl.replace(/^https?:/, '');   // 编辑器用协议相对 URL
  }
  log('调用 save…');
  const postData = {
    title: item.title, brief: '', content: content, channelId: 24, categoryId: -1, id: 0,
    userColumnId: 0, columnNewsIds: [], businessCode: 0, declareOriginal: false, cover: coverUrl,
    topicIds: [], isAd: 0, userLabels: '[]', reprint: false, customTags: '', infoResource: 0,
    creationStatement: '0', additionalStatement: null,
    sourceUrl: '', visibleToLoginedUsers: 0, attrIds: [], auto: true, accountId: Number(accountId)
  };
  const saveRes = await fetch('https://mp.sohu.com/mpbp/bp/news/v4/news/draft/v2?accountId=' + accountId, {
    method: 'POST',
    headers: HDRS(cookieStr, { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'dv-id': deviceId, 'sp-cm': mpCv }),
    body: JSON.stringify(postData)
  });
  const res = await saveRes.json().catch(() => ({}));
  log('save → success=' + res.success + (res.data ? ' data=' + res.data : '') + (res.msg ? ' msg=' + res.msg : '') + (res.code !== undefined ? ' code=' + res.code : ''));
  if (res.code === 1300 || /未授权客户端/.test(res.msg || '')) {
    throw new Error('搜狐客户端设备未授权(code:1300):当前 dv-id 未在服务端完成短信验证——请在授权窗口打开搜狐编辑器,完成一次短信验证(客户端授权)后重试');
  }
  if (!(res.success && res.data)) {
    throw new Error('搜狐 save 失败: ' + (res.msg || JSON.stringify(res).slice(0, 200)));
  }
  const postId = res.data;

  // 4. 发布模式:POST publish/v2(与 draft/v2 同请求体,含 id)
  if (!draft) {
    log('提交正式发布…');
    postData.id = postId;
    const pubRes = await fetch('https://mp.sohu.com/mpbp/bp/news/v4/news/publish/v2?accountId=' + accountId, {
      method: 'POST',
      headers: HDRS(cookieStr, { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'dv-id': deviceId, 'sp-cm': mpCv }),
      body: JSON.stringify(postData)
    });
    const pj = await pubRes.json().catch(() => ({}));
    log('publish → success=' + pj.success + ' code=' + pj.code + (pj.msg ? ' msg=' + pj.msg : ''));
    if (!pj.success) {
      throw new Error('搜狐发布失败: ' + (pj.msg || JSON.stringify(pj).slice(0, 200)) + '（草稿已保存 postId=' + postId + '，可人工在搜狐后台发布）');
    }
    log('✅ 搜狐正式发布成功 postId=' + postId);
    // ⚠ 落盘 url 必须是对外文章页，不能是后台管理页（0917 用户指出「搜狐有访问页面的哦」）：
    //   搜狐的公开链接形态 = https://www.sohu.com/a/<newsId>_<accountId>（newsId 即这里的 postId）。
    //   旧写法落后台页 → collect_links 只能标「后台页（无单篇对外链接形态）」，链接表等于没给。
    //   后台页仍可人工打开：https://mp.sohu.com/mpfe/v4/contentManagement/first/page
    return {
      url: 'https://www.sohu.com/a/' + postId + '_' + accountId,
      articleId: String(postId), manageUrl: 'https://mp.sohu.com/mpfe/v4/contentManagement/first/page',
      mode: 'publish', api: 'v4'
    };
  }

  const draftUrl = 'https://mp.sohu.com/mpfe/v4/contentManagement/news/addarticle?spm=smmp.articlelist.0.0&contentStatus=2&id=' + postId;
  log('✅ 搜狐草稿成功 postId=' + postId);
  return { url: draftUrl, articleId: String(postId), mode: 'draft', api: 'v4' };
}

async function probe(page, log) {
  const cookieStr = await getCookies(page);
  const r = await fetch('https://mp.sohu.com/mpbp/bp/account/list?_=' + Date.now(), { method: 'GET', headers: HDRS(cookieStr) });
  const j = await r.json().catch(() => ({}));
  const acc = j.data && j.data.data && j.data.data[0] && j.data.data[0].accounts && j.data.data[0].accounts[0];
  log('搜狐 v4 checkAuth:', acc ? acc.nickName : '未登录');
  return j;
}

module.exports = { publish, probe, name: 'sohu' };
