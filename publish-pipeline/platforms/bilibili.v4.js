// platforms/bilibili.v4.js —— B站专栏发布适配器 v4(API-based)
// 思路:复用浏览器 Cookie(SESSDATA/bili_jct/DedeUserID)+ csrf=bili_jct 调 B站官方 Web API
//   创建草稿: POST https://api.bilibili.com/x/article/creative/draft/addupdate
//   正式发布: POST https://api.bilibili.com/x/article/creative/article/submit
//   图片上传: POST https://member.bilibili.com/x/web/article/upcover(form-data)
// 参考:SocialSisterYi/bilibili-API-collect、zihengCat/bilibili-zhuanlan-markdown-tool、BiliExper

const fs = require('fs');
const path = require('path');
const { getCookies: cookiesOf } = require('../lib/adapter-kit');   // 0917 收编：同构工具唯一正本
const DOMAIN = 'www.bilibili.com';
const getCookies = (page) => cookiesOf(page, DOMAIN);

const HDRS = (cookieStr, extra = {}) => ({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  'Referer': 'https://member.bilibili.com/platform/upload-text',
  'Origin': 'https://member.bilibili.com',
  'Cookie': cookieStr,
  ...extra
});

// B站 md→html：0910 起下沉到 lib/helpers.markdownToBlocksHtml（与知乎 html 缺失兜底共用）。
// 分块规则与排版事故定论见该函数注释与 AGENTS.md「B站专栏段间大空隙事故」。
const markdownToHtml = require('../lib/helpers').markdownToBlocksHtml;

// 上传图片(专栏图床)，返回 url
// 0904 实测定论：旧接口 member/x/web/article/upcover 已废弃（一律 -400 请求错误，
// 页面内 fetch + WBI 签名均无效）；改用动态图片上传 upload_bfs（新专栏编辑器同源接口），
// multipart 字段为 file_up（开源文档 docs/dynamic/publish.md，已实测 code=0）
// 0912：B站专栏配图写法规范写死 ≤2M，但适配器原先是原图直传（规范写了、代码没做=等于没生效）。
// 现接入共享压缩（lib/helpers.js 的 shrinkImageIfNeeded），超 2MB 先压成 JPEG 再传。
const SAFE_MAX_BYTES = 2 * 1024 * 1024;   // 2MB（写法规范上限）
async function uploadImage(cookieStr, csrf, imgPath, log) {
  try {
    const { shrinkImageIfNeeded } = require('../lib/helpers');
    const shrunk = shrinkImageIfNeeded(imgPath, { maxBytes: SAFE_MAX_BYTES });
    if (shrunk.note) log('  ⚠ ' + path.basename(imgPath) + ': ' + shrunk.note);
    imgPath = shrunk.path;
    const buf = fs.readFileSync(imgPath);
    const ext = (path.extname(imgPath).slice(1).toLowerCase() || 'jpg').replace(/[^a-z]/g, '') || 'jpg';
    const form = new FormData();
    form.append('file_up', new Blob([buf], { type: 'image/' + (ext === 'jpg' ? 'jpeg' : ext) }), 'image.' + ext);
    form.append('biz', 'new_dyn');
    form.append('csrf', csrf);
    const r = await fetch('https://api.bilibili.com/x/dynamic/feed/draw/upload_bfs', {
      method: 'POST', headers: HDRS(cookieStr, { 'X-Requested-With': 'XMLHttpRequest' }), body: form
    });
    const j = await r.json();
    if (j.code === 0 && j.data && j.data.image_url) {
      const url = String(j.data.image_url).replace(/^http:\/\//, 'https://');
      log('  图片已上传: ' + path.basename(imgPath) + ' → ' + url.slice(0, 60));
      return url;
    }
    log('  图片上传失败: ' + (j.message || JSON.stringify(j).slice(0, 80)));
    return null;
  } catch (e) { log('  图片上传异常: ' + e.message.slice(0, 60)); return null; }
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  const draft = opts.draft !== false;
  log('B站专栏 v4(API 模式,' + (draft ? '草稿' : '发布') + ')…');
  const cookieStr = await getCookies(page);
  const csrf = (cookieStr.match(/bili_jct=([^;]+)/) || [])[1];
  if (!cookieStr.includes('SESSDATA') || !csrf) throw new Error('B站未登录或缺少 bili_jct，请先授权');

  // 1. checkAuth
  const authRes = await fetch('https://api.bilibili.com/x/web-interface/nav', { method: 'GET', headers: HDRS(cookieStr) });
  const authJson = await authRes.json();
  if (authJson.code !== 0 || !authJson.data || !authJson.data.isLogin) throw new Error('B站未登录: ' + (authJson.message || JSON.stringify(authJson).slice(0, 120)));
  log('登录态有效: ' + authJson.data.uname);

  // 2. 正文 HTML + 图片上传(插入正文)
  // 0910 定论：B站正文一律用自带转换器。md2batch 的通用 html 方言(内联样式)块间夹裸换行,
  // B站编辑器会把标签间换行渲染成 <br> → 每个段间多一根空行、标题前后两根(段间大空隙事故根因之二);
  // 且 item.html 优先会绕过下方分块转换器。B站按管线约定 content=md,故 content 优先,html 仅兜底。
  let html = item.content ? markdownToHtml(item.content) : (item.html || '');
  if (item.images && item.images.length) {
    log('上传 ' + item.images.length + ' 张配图…');
    const urls = [];
    for (const img of item.images) {
      if (opts.cancel) throw new Error('用户取消');
      const url = await uploadImage(cookieStr, csrf, img, log);
      if (url) urls.push(url);
    }
    // <!--IMGN--> 占位符按序替换为已上传图（与 weixin/sohu 同约定）；多余占位符清除防泄漏为正文文本
    let qi = 0;
    html = html.replace(/<!--IMG\d+-->/g, () => (qi < urls.length
      ? '<figure class="img-box" contenteditable="false"><img src="' + urls[qi++] + '"></figure>'
      : ''));
    for (; qi < urls.length; qi++) html += '<figure class="img-box" contenteditable="false"><img src="' + urls[qi] + '"></figure>';
  } else {
    html = html.replace(/<!--IMG\d+-->/g, '');
  }
  const words = (item.content || '').replace(/\s/g, '').length;
  const summary = (item.summary || item.content || '').slice(0, 100);

  // 3. 创建/更新草稿
  const postData = {
    title: item.title,
    content: html,
    summary,
    words,
    category: 0,
    list_id: 0,
    tid: 4,
    reprint: 0,
    media_id: 0,
    spoiler: 0,
    original: 1,
    dynamic_intro: '',
    tags: '',
    csrf
  };
  log('调用 draft/addupdate…');
  const saveRes = await fetch('https://api.bilibili.com/x/article/creative/draft/addupdate', {
    method: 'POST', headers: HDRS(cookieStr, { 'Content-Type': 'application/x-www-form-urlencoded' }),
    body: new URLSearchParams(postData).toString()
  });
  const saveJson = await saveRes.json();
  const aid = saveJson.data && saveJson.data.aid;
  log('draft/addupdate → code=' + saveJson.code + ' aid=' + (aid || ''));

  if (saveJson.code === 0 && aid) {
    if (!draft) {
      const subData = { ...postData, aid };
      const subRes = await fetch('https://api.bilibili.com/x/article/creative/article/submit', {
        method: 'POST', headers: HDRS(cookieStr, { 'Content-Type': 'application/x-www-form-urlencoded' }),
        body: new URLSearchParams(subData).toString()
      });
      const subJson = await subRes.json();
      if (subJson.code === 0) {
        const cvid = subJson.data && (subJson.data.cvid || subJson.data.aid);
        return { url: 'https://www.bilibili.com/read/cv' + cvid, articleId: String(cvid), mode: 'publish', api: 'v4' };
      }
      throw new Error('B站发布失败: ' + (subJson.message || JSON.stringify(subJson).slice(0, 150)));
    }
    return { url: 'https://member.bilibili.com/platform/upload-text?aid=' + aid, articleId: String(aid), mode: 'draft', api: 'v4' };
  }
  throw new Error('B站创建草稿失败: ' + (saveJson.message || JSON.stringify(saveJson).slice(0, 200)));
}

async function probe(page, log) {
  const cookieStr = await getCookies(page);
  const r = await fetch('https://api.bilibili.com/x/web-interface/nav', { method: 'GET', headers: HDRS(cookieStr) });
  const j = await r.json();
  log('B站 v4 checkAuth:', j.code, j.data && j.data.uname, j.data && j.data.isLogin);
  return j;
}

module.exports = { publish, probe, name: 'bilibili', _internals: { markdownToHtml } };
