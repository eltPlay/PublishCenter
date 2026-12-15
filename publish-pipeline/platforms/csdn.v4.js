// platforms/csdn.v4.js —— CSDN 发布适配器 v4(API-based,替代 v3 填表)
// 思路源自 Wechatsync 开源 adapter:复用浏览器 Cookie 直接调 CSDN 官方发布 API
//   saveArticle:  POST bizapi.csdn.net/blog-console-api/v3/mdeditor/saveArticle(HMAC-SHA256 签名)
//   checkAuth:    GET  bizapi.csdn.net/blog-console-api/v3/editor/getBaseInfo
//   图片上传:     POST /resource-api/v1/image/direct/upload/signature → 华为云 OBS
// 优势:不受 UI 改版/弹窗遮挡/元素加载慢影响,2~3 次 HTTP 请求完成,稳定快速
// 接口与 v3 一致:publish(page, item, cfg, log, outDir, opts),opts.draft !== false 即存草稿
//   注:API 模式不需要 page 导航,仅需 page.context() 拿 Cookie(浏览器已在登录态)

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { interleaveImages, markdownToBlocksHtml, shrinkImageIfNeeded } = require('../lib/helpers');

const API_KEY = 'REDACTED';
const API_SECRET = '9znpamsyl2c7cdrr9sas0le9vbc3r6ba';

function uuid() { return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8); return v.toString(16); }); }
function hmacSha256(msg, secret) { return crypto.createHmac('sha256', secret).update(msg).digest('base64'); }

function signHeaders(apiPath, method, cookieStr) {
  const nonce = uuid();
  const signStr = method === 'GET'
    ? `GET\n*/*\n\n\n\nx-ca-key:${API_KEY}\nx-ca-nonce:${nonce}\n${apiPath}`
    : `POST\n*/*\n\napplication/json\n\nx-ca-key:${API_KEY}\nx-ca-nonce:${nonce}\n${apiPath}`;
  const headers = {
    'accept': '*/*',
    'x-ca-key': API_KEY,
    'x-ca-nonce': nonce,
    'x-ca-signature': hmacSha256(signStr, API_SECRET),
    'x-ca-signature-headers': 'x-ca-key,x-ca-nonce',
    'Origin': 'https://editor.csdn.net',
    'Referer': 'https://editor.csdn.net/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
    'Cookie': cookieStr
  };
  if (method === 'POST') headers['content-type'] = 'application/json';
  return headers;
}

function htmlToMarkdown(html) {
  let md = html || '';
  md = md.replace(/<h1[^>]*>(.*?)<\/h1>/gi, '# $1\n').replace(/<h2[^>]*>(.*?)<\/h2>/gi, '## $1\n')
    .replace(/<h3[^>]*>(.*?)<\/h3>/gi, '### $1\n').replace(/<h4[^>]*>(.*?)<\/h4>/gi, '#### $1\n')
    .replace(/<(b|strong)[^>]*>(.*?)<\/(b|strong)>/gi, '**$2**').replace(/<(i|em)[^>]*>(.*?)<\/(i|em)>/gi, '*$2*')
    .replace(/<code[^>]*>(.*?)<\/code>/gi, '`$1`').replace(/<li[^>]*>(.*?)<\/li>/gi, '\nLI_S$1LI_E\n')
    .replace(/<p[^>]*>(.*?)<\/p>/gi, '$1\n\n').replace(/<div[^>]*>(.*?)<\/div>/gi, '$1\n')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/LI_S(.*?)LI_E/g, '- $1')
    .replace(/\n{3,}/g, '\n\n').trim();
  return md;
}

// ===== 图片大小限制（0907 实测定论）=====
// CSDN 图床 = 华为云 OBS，POST policy 里写死 ["content-length-range", 0, 5242880]（5 MB）。
// 超限 OBS 返回 HTTP 400 + XML <Code>EntityTooLarge</Code>，
// 原实现直接 obsRes.json() 会把它报成无意义的「XML 解析错误」。
// 实测：4.90MB 通过 / 5.00MB 起失败（multipart 表单本身还有开销，安全线取 4.5MB）。
// 0912：压缩逻辑已下沉到 lib/helpers.js 的 shrinkImageIfNeeded（共享版），此处只传本平台阈值。
const OBS_MAX_BYTES = 5242880;   // OBS 硬上限
const SAFE_MAX_BYTES = 4718592;  // 安全线 4.5MB（预留 multipart 开销）

// 上传本地图片到 CSDN(签名 + OBS),返回 imageUrl
async function uploadImage(cookieStr, imgPath, log) {
  try {
    const shrunk = shrinkImageIfNeeded(imgPath, { maxBytes: SAFE_MAX_BYTES });
    if (shrunk.note) log('  ⚠ ' + path.basename(imgPath) + ': ' + shrunk.note);
    imgPath = shrunk.path;
    const ext = ['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(shrunk.ext) ? shrunk.ext : 'jpg';
    const validExt = ext;
    const sigPath = '/resource-api/v1/image/direct/upload/signature';
    const sigRes = await fetch('https://bizapi.csdn.net' + sigPath, {
      method: 'POST',
      headers: signHeaders(sigPath, 'POST', cookieStr),
      body: JSON.stringify({ imageTemplate: '', appName: 'direct_blog_markdown', imageSuffix: validExt })
    });
    const sigJson = await sigRes.json();
    if (sigJson.code !== 200 || !sigJson.data) { log('  图片签名失败,跳过: ' + path.basename(imgPath)); return null; }
    const up = sigJson.data;
    const cp = up.customParam;
    const buf = fs.readFileSync(imgPath);
    const blob = new Blob([buf], { type: 'image/' + (validExt === 'jpg' ? 'jpeg' : validExt) });
    const form = new FormData();
    form.append('key', up.filePath); form.append('policy', up.policy); form.append('signature', up.signature);
    form.append('callbackBody', up.callbackBody); form.append('callbackBodyType', up.callbackBodyType);
    form.append('callbackUrl', up.callbackUrl); form.append('AccessKeyId', up.accessId);
    form.append('x:rtype', cp.rtype); form.append('x:filePath', cp.filePath); form.append('x:isAudit', String(cp.isAudit));
    form.append('x:x-image-app', cp['x-image-app']); form.append('x:type', cp.type);
    form.append('x:x-image-suffix', cp['x-image-suffix']); form.append('x:username', cp.username);
    form.append('file', blob, 'image.' + validExt);
    // 先取文本再判定：OBS 成功回 JSON，失败回 XML（直接 .json() 会抛无意义的「XML 解析错误」）
    const obsRes = await fetch(up.host, { method: 'POST', body: form });
    const raw = await obsRes.text();
    if (/^\s*<\?xml|<Error/i.test(raw)) {
      const code = (raw.match(/<Code>([^<]*)<\/Code>/) || [, '?'])[1];
      const msg = (raw.match(/<Message>([^<]*)<\/Message>/) || [, raw.slice(0, 120)])[1];
      let hint = `OBS 拒绝: ${code} - ${msg}`;
      if (code === 'EntityTooLarge') hint += `（CSDN 图床上限 ${(OBS_MAX_BYTES / 1048576).toFixed(0)}MB，安全线 ${(SAFE_MAX_BYTES / 1048576).toFixed(1)}MB）`;
      log('  ' + hint + ' → ' + path.basename(imgPath));
      return null;
    }
    let obsJson;
    try { obsJson = JSON.parse(raw); }
    catch (_) { log('  OBS 返回非 JSON: ' + path.basename(imgPath) + ' :: ' + raw.slice(0, 100)); return null; }
    if (obsJson.code === 200 && obsJson.data && obsJson.data.imageUrl) { log('  图片已上传: ' + path.basename(imgPath)); return obsJson.data.imageUrl; }
    log('  OBS 上传失败: ' + path.basename(imgPath) + ' :: ' + raw.slice(0, 120)); return null;
  } catch (e) { log('  图片上传异常: ' + e.message.slice(0, 60)); return null; }
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  const draft = opts.draft !== false;
  log('CSDN v4(API 模式,' + (draft ? '草稿' : '发布') + ')…');

  // 1. 从浏览器 context 拿 Cookie(浏览器已在登录态)
  const cookies = await page.context().cookies('https://www.csdn.net');
  const cookieStr = cookies.map(c => c.name + '=' + c.value).join('; ');
  log('拿到 ' + cookies.length + ' 个 Cookie');

  // 2. checkAuth(验证登录态)
  const authPath = '/blog-console-api/v3/editor/getBaseInfo';
  const authRes = await fetch('https://bizapi.csdn.net' + authPath, { method: 'GET', headers: signHeaders(authPath, 'GET', cookieStr) });
  const authJson = await authRes.json();
  if (authJson.code !== 200) throw new Error('CSDN 未登录或签名失败: ' + (authJson.message || authJson.msg || JSON.stringify(authJson).slice(0, 150)));
  log('登录态有效: ' + (authJson.data && authJson.data.nickname));

  // 3. 正文 markdown（优先用原始 markdown 字段，保留 ## 标题/代码块/列表，避免打平纯文本导致乱码）
  let markdown = (item.markdown && item.markdown.trim()) || (item.content && item.content.trim()) || htmlToMarkdown(item.html || '');
  // 0911 定论：content(HTML) 必须由 markdown 用共享分块转换器生成，且**放在图片穿插之后**生成。
  // 旧版直接用 md2batch 的 item.html（内联样式方言）——代码围栏被当普通段落、代码缩进被 HTML
  // 折叠，CSDN 页面渲染的正是 content 字段 → 代码块排版全乱（0911 用户实测反馈）。

  // 4. 图片:上传到 CSDN;有 <!--IMGN--> 占位符按序替换,无占位符按空行分段均分穿插,退化为追加文末
  if (item.images && item.images.length) {
    log('上传 ' + item.images.length + ' 张配图…');
    const tags = [];
    for (let i = 0; i < item.images.length; i++) {
      if (opts.cancel) throw new Error('用户取消');
      const url = await uploadImage(cookieStr, item.images[i], log);
      if (url) tags[i] = '![](' + url + ')';
    }
    const before = markdown;
    markdown = interleaveImages(markdown, tags);
    if (!/<!--\s*IMG\d+\s*-->/.test(before) && tags.filter(Boolean).length) log('  无占位符，已按段落穿插 ' + tags.filter(Boolean).length + ' 张图');
  }

  // 4b. 封面:上传 item.cover 并作为单图封面(cover_type=1)
  let coverUrl = null;
  if (item.cover && fs.existsSync(item.cover)) {
    log('上传封面…');
    coverUrl = await uploadImage(cookieStr, item.cover, log);
    if (!coverUrl) log('  ⚠ 封面上传失败，将无封面');
  }

  // 4c. content(HTML) 生成：共享分块转换器（含穿插后的正文图；代码围栏转 <pre> 且内容 HTML 转义）
  const htmlContent = markdown ? markdownToBlocksHtml(markdown) : (item.html || '');

  // 5. saveArticle(草稿 status=2/pubStatus=draft;正式发布 status=0/pubStatus=publish,同端点)
  const savePath = '/blog-console-api/v3/mdeditor/saveArticle';
  const body = {
    title: item.title,
    markdowncontent: markdown,
    content: htmlContent,
    readType: 'public', level: 0,
    // 正式发布时 CSDN 要求必填标签(code=400 请设置文章标签),缺省给一个通用标签
    tags: Array.isArray(item.tags) ? item.tags.join(',') : (item.tags || (draft ? '' : '经验分享')),
    status: draft ? 2 : 0, categories: '', type: 'original', original_link: '',
    authorized_status: false, not_auto_saved: '1', source: 'pc_mdeditor',
    cover_images: coverUrl ? [coverUrl] : [], cover_type: coverUrl ? 1 : 1, is_new: 1, vote_id: 0, resource_id: '',
    pubStatus: draft ? 'draft' : 'publish', creator_activity_id: ''
  };
  log('调用 saveArticle…');
  const saveRes = await fetch('https://bizapi.csdn.net' + savePath, {
    method: 'POST',
    headers: signHeaders(savePath, 'POST', cookieStr),
    body: JSON.stringify(body)
  });
  const saveJson = await saveRes.json();
  log('saveArticle → code=' + saveJson.code + (saveJson.data && saveJson.data.id ? ' id=' + saveJson.data.id : ''));

  if (saveJson.code === 200 && saveJson.data && saveJson.data.id) {
    const articleId = saveJson.data.id;
    if (!draft) {
      const url = (saveJson.data.url || '').replace(/http:/, 'https:') || ('https://blog.csdn.net/' + (authJson.data && authJson.data.username || '') + '/article/details/' + articleId);
      log('✅ CSDN 正式发布成功 articleId=' + articleId + ' url=' + url);
      return { url, articleId, mode: 'publish', api: 'v4' };
    }
    const draftUrl = saveJson.data.url || ('https://editor.csdn.net/md?articleId=' + articleId);
    log('✅ CSDN 草稿成功 articleId=' + articleId);
    return { url: draftUrl, articleId, mode: 'draft', api: 'v4' };
  }
  throw new Error('CSDN saveArticle 失败: ' + (saveJson.msg || saveJson.message || JSON.stringify(saveJson).slice(0, 200)));
}

async function probe(page, log) {
  const cookies = await page.context().cookies('https://www.csdn.net');
  const cookieStr = cookies.map(c => c.name + '=' + c.value).join('; ');
  const authPath = '/blog-console-api/v3/editor/getBaseInfo';
  const r = await fetch('https://bizapi.csdn.net' + authPath, { method: 'GET', headers: signHeaders(authPath, 'GET', cookieStr) });
  const j = await r.json();
  log('CSDN v4 checkAuth:', j.code, j.data && j.data.nickname);
  return j;
}

module.exports = { publish, probe, name: 'csdn', uploadImage, OBS_MAX_BYTES, SAFE_MAX_BYTES };
