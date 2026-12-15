// platforms/baijiahao.v4.js —— 百家号发布适配器 v4(API-based,替代 v3 填表)
// 思路源自 Wechatsync 开源 adapter:复用浏览器 Cookie 直接调百家号官方 API
//   checkAuth:  GET  baijiahao.baidu.com/builder/app/appinfo
//   取 token:   GET  baijiahao.baidu.com/builder/rc/edit → HTML 提取 window.__BJH__INIT__AUTH__
//   保存草稿:   POST baijiahao.baidu.com/pcui/article/save?callback=bjhdraft(JSONP 剥壳)
//   正式发布:   POST baijiahao.baidu.com/pcui/article/publish?type=news&callback=bjhpublish
//               (2026-08-28 编辑器实捕:同 form 结构 + article_id + BJH_FE_NOUNCE,发布后跳 /builder/rc/clue)
//   图片上传:   POST baijiahao.baidu.com/pcui/picture/uploadproxy(FormData → ret.https_url)
// 优势:无签名,免 cheetah-upload 弹窗/AI 声明勾选 UI 操作
// 接口与 v3 一致:publish(page, item, cfg, log, outDir, opts),opts.draft !== false 即存草稿

const fs = require('fs');
const path = require('path');
const { interleaveImages, markdownToBlocksHtml } = require('../lib/helpers');
const { getCookies: cookiesOf } = require('../lib/adapter-kit');   // 0917 收编：同构工具唯一正本
const DOMAIN = 'baijiahao.baidu.com';
const getCookies = (page) => cookiesOf(page, DOMAIN);

const HDRS = (cookieStr, extra = {}) => ({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  'Origin': 'https://baijiahao.baidu.com',
  'Referer': 'https://baijiahao.baidu.com/',
  'Cookie': cookieStr,
  ...extra
});

// 上传本地图片 → https_url
async function uploadImage(cookieStr, imgPath, log) {
  try {
    const buf = fs.readFileSync(imgPath);
    const ext = (path.extname(imgPath).slice(1).toLowerCase() || 'jpg');
    const mime = ext === 'png' ? 'image/png' : 'image/jpeg';
    const blob = new Blob([buf], { type: mime });
    const form = new FormData();
    form.append('media', blob, 'image.' + ext);
    form.append('type', 'image');
    form.append('app_id', 'REDACTED_APP_ID');
    form.append('is_waterlog', '1');
    form.append('save_material', '1');
    form.append('no_compress', '0');
    form.append('is_events', '');
    form.append('article_type', 'news');
    const r = await fetch('https://baijiahao.baidu.com/pcui/picture/uploadproxy', { method: 'POST', headers: HDRS(cookieStr), body: form });
    const j = await r.json();
    if (j.errmsg === 'success' && j.ret && j.ret.https_url) { log('  图片已上传: ' + path.basename(imgPath)); return j.ret.https_url; }
    log('  图片上传失败: ' + (j.errmsg || '')); return null;
  } catch (e) { log('  图片上传异常: ' + e.message.slice(0, 60)); return null; }
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  const draft = opts.draft !== false;
  log('百家号 v4(API 模式,' + (draft ? '草稿' : '发布') + ')…');
  const cookieStr = await getCookies(page);
  log('拿到 Cookie,长度 ' + cookieStr.length);

  // 1. checkAuth
  const infoRes = await fetch('https://baijiahao.baidu.com/builder/app/appinfo?_=' + Date.now(), { method: 'GET', headers: HDRS(cookieStr) });
  const infoJson = await infoRes.json().catch(() => ({}));
  if (!(infoJson.errmsg === 'success' && infoJson.data && infoJson.data.user)) throw new Error('百家号未登录: ' + JSON.stringify(infoJson).slice(0, 150));
  log('登录态有效: ' + infoJson.data.user.name);

  // 2. 取 auth token(从 /builder/rc/edit HTML 提取 window.__BJH__INIT__AUTH__)
  log('提取 auth token…');
  const editRes = await fetch('https://baijiahao.baidu.com/builder/rc/edit', { method: 'GET', headers: HDRS(cookieStr) });
  const editHtml = await editRes.text();
  const m = editHtml.match(/window\.__BJH__INIT__AUTH__\s*=\s*['"]([^'"]+)['"]/);
  if (!m) throw new Error('提取 auth token 失败(登录可能失效)');
  const authToken = m[1];
  log('auth token 已获取');

  // 3. 正文 HTML + 图片(本地上传拿 https_url;有占位符按序替换,无占位符按段落均分穿插,退化为追加文末)
  // 1029 C11：契约允许 html/content/markdown 三选一；旧实现只认 item.html，markdown-only
  // 批次会发空正文；content 兜底还会拼出嵌套 <p>。与知乎/CSDN 对齐走 markdownToBlocksHtml。
  let content = item.html || (item.content ? markdownToBlocksHtml(item.content) : '');
  if (!String(content || '').trim()) throw new Error('百家号正文为空（item.html 与 item.content 都没提供）');
  if (item.images && item.images.length) {
    log('上传 ' + item.images.length + ' 张配图…');
    const tags = [];
    for (let i = 0; i < item.images.length; i++) {
      if (opts.cancel) throw new Error('用户取消');
      const url = await uploadImage(cookieStr, item.images[i], log);
      if (!url) continue;
      tags[i] = '<p><img src="' + url + '"></p>';
    }
    const before = content;
    content = interleaveImages(content, tags);
    if (!/<!--\s*IMG\d+\s*-->/.test(before) && tags.filter(Boolean).length) log('  无占位符，已按段落穿插 ' + tags.filter(Boolean).length + ' 张图');
  }

  // 封面:上传 item.cover 作为封面(cover_images 字段)
  let coverUrl = null;
  if (item.cover && fs.existsSync(item.cover)) {
    log('上传封面…');
    coverUrl = await uploadImage(cookieStr, item.cover, log);
    if (!coverUrl) log('  ⚠ 封面上传失败，将无封面');
  }

  // 4. 保存草稿(JSONP 响应剥壳)
  log('调用 save…');
  const plainLen = (item.content || '').replace(/\s+/g, '').length || String(content.length);
  const saveBody = {
    title: item.title,
    content: content,
    feed_cat: '1',
    len: String(plainLen),
    activity_list: JSON.stringify([{ id: 408, is_checked: 0 }]),
    source_reprinted_allow: '0',
    original_status: '0',
    original_handler_status: '1',
    isBeautify: 'false',
    subtitle: '',
    bjhtopic_id: '',
    bjhtopic_info: '',
    type: 'news'
  };
  if (coverUrl) saveBody.cover_images = JSON.stringify([{ src: coverUrl }]);
  const saveRes = await fetch('https://baijiahao.baidu.com/pcui/article/save?callback=bjhdraft', {
    method: 'POST',
    headers: HDRS(cookieStr, { 'Content-Type': 'application/x-www-form-urlencoded', 'token': authToken }),
    body: new URLSearchParams(saveBody)
  });
  const text = await saveRes.text();
  const jsonStr = text.replace(/^bjhdraft\(/, '').replace(/\)$/, '');
  const res = JSON.parse(jsonStr);
  log('save → errno=' + res.errno + ' errmsg=' + res.errmsg);
  if (!(res.errmsg === 'success' && res.ret && res.ret.article_id)) {
    throw new Error('百家号 save 失败: ' + (res.errmsg || JSON.stringify(res).slice(0, 200)));
  }
  const articleId = res.ret.article_id;

  // 5. 发布模式:POST /pcui/article/publish(编辑器实捕同款 form 结构)
  if (!draft) {
    log('提交正式发布…');
    const nonce = Array.from({ length: 32 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
    const pubBody = {
      'type': 'news',
      'title': item.title,
      'content': content,
      'auto_mount_goods': '0',
      'news_mount': '',
      'len': String(plainLen),
      'activity_list[0][id]': 'ttv', 'activity_list[0][is_checked]': '1',
      'activity_list[1][id]': 'ai_tts', 'activity_list[1][is_checked]': '1',
      'activity_list[2][id]': 'telphone', 'activity_list[2][is_checked]': '0',
      // 1214 最终口径：AI 标识不是必填；平台有已核实勾选项则由适配器自动勾选（本条保持 '1'＝勾选「内容由 AI 生成」）。
      // 正文标准行可有可无（md2batch 不拦不警），后台勾选与正文行不再互为替代；首跑后仍要核对是否真落库（见 规范/各平台写法规范.md 五）。
      'activity_list[3][id]': 'aigc_bjh_status', 'activity_list[3][is_checked]': '1',
      'abstract_from': '1',
      'isBeautify': 'false',
      'usingImgFilter': 'false',
      'first_exclusive_publish_v2': '3',
      'cover_layout': 'one',
      'cover_images': JSON.stringify(coverUrl ? [{ src: coverUrl, cropData: {}, machine_chooseimg: 0, isLegal: 0 }] : []),
      '_cover_images_map': '[]',
      'source': 'upload',
      'cover_source': coverUrl ? 'upload' : '',
      'subtitle': '',
      'bjhtopic_id': '',
      'bjhtopic_info': '',
      'clue': '',
      'bjhmt': '',
      'order_id': '',
      'BJH_FE_NOUNCE': nonce,
      'aigc_rebuild': '',
      'image_edit_point': JSON.stringify([
        { img_type: 'cover', img_num: { template: 0, font: 0, filter: 0, paster: 0, cut: 0, any: 0 } },
        { img_type: 'body', img_num: { template: 0, font: 0, filter: 0, paster: 0, cut: 0, any: 0 } }
      ]),
      'article_id': String(articleId)
    };
    const pubRes = await fetch('https://baijiahao.baidu.com/pcui/article/publish?type=news&callback=bjhpublish', {
      method: 'POST',
      headers: HDRS(cookieStr, { 'Content-Type': 'application/x-www-form-urlencoded', 'token': authToken, 'Referer': 'https://baijiahao.baidu.com/builder/rc/edit?type=news&article_id=' + articleId }),
      body: new URLSearchParams(pubBody)
    });
    const pubText = await pubRes.text();
    let pubJson;
    try { pubJson = JSON.parse(pubText.replace(/^bjhpublish\(/, '').replace(/\)$/, '')); }
    catch (e) { throw new Error('百家号 publish 响应非 JSON: ' + pubText.slice(0, 150)); }
    log('publish → errno=' + pubJson.errno + ' errmsg=' + pubJson.errmsg);
    if (pubJson.errno !== undefined && Number(pubJson.errno) !== 0) {
      throw new Error('百家号发布失败: ' + (pubJson.errmsg || pubJson.message || JSON.stringify(pubJson).slice(0, 200)) + '（草稿已保存 article_id=' + articleId + '，可人工发布）');
    }
    if (pubJson.errmsg !== 'success') {
      throw new Error('百家号发布失败: ' + (pubJson.errmsg || pubJson.message || JSON.stringify(pubJson).slice(0, 200)) + '（草稿已保存 article_id=' + articleId + '，可人工发布）');
    }
    const artUrl = 'https://baijiahao.baidu.com/s?id=' + articleId;
    log('✅ 百家号正式发布成功 article_id=' + articleId);
    return { url: artUrl, articleId, mode: 'publish', api: 'v4' };
  }

  const draftUrl = 'https://baijiahao.baidu.com/builder/rc/edit?type=news&article_id=' + articleId;
  log('✅ 百家号草稿成功 article_id=' + articleId);
  return { url: draftUrl, articleId, mode: 'draft', api: 'v4' };
}

async function probe(page, log) {
  const cookieStr = await getCookies(page);
  const r = await fetch('https://baijiahao.baidu.com/builder/app/appinfo?_=' + Date.now(), { method: 'GET', headers: HDRS(cookieStr) });
  const j = await r.json().catch(() => ({}));
  log('百家号 v4 checkAuth:', j.data && j.data.user ? j.data.user.name : '未登录');
  return j;
}

module.exports = { publish, probe, name: 'baijiahao' };
