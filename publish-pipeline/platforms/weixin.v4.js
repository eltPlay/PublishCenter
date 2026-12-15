// platforms/weixin.v4.js —— 微信公众号发布适配器 v4(API-based,替代 v3 填表)
// 思路源自 Wechatsync 开源 adapter:复用浏览器 Cookie 直接调公众号官方 API
//   checkAuth:  GET  mp.weixin.qq.com/ → HTML 提取 token/ticket/user_name/nick_name/svrTime
//   保存草稿:   POST mp.weixin.qq.com/cgi-bin/operate_appmsg?t=ajax-response&sub=create&type=77
//   图片上传:   POST mp.weixin.qq.com/cgi-bin/filetransfer?action=upload_material(需 ticket/svr_time)
// 优势:免 token 动态拼接/作者下拉/iframe 编辑器注入等 UI 操作
// 注意:公众号不允许非微信域名外链,stripExternalLinks 会把 geo.example.com 等链接转为纯文字(符合规则)
// 接口与 v3 一致:publish(page, item, cfg, log, outDir, opts),opts.draft !== false 即存草稿

const fs = require('fs');
const path = require('path');
const { interleaveImages, markdownToWechatHtml } = require('../lib/helpers');
const { getCookies: cookiesOf } = require('../lib/adapter-kit');   // 0917 收编：同构工具唯一正本
const DOMAIN = 'mp.weixin.qq.com';
const getCookies = (page) => cookiesOf(page, DOMAIN);

const HDRS = (cookieStr, extra = {}) => ({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  'Origin': 'https://mp.weixin.qq.com',
  'Referer': 'https://mp.weixin.qq.com/',
  'Cookie': cookieStr,
  ...extra
});

// 移除非微信域名外链(保留文字),符合公众号规则
function stripExternalLinks(html) {
  return (html || '').replace(/<a\s+[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, text) => {
    if (href && (href.includes('mp.weixin.qq.com') || href.includes('weixin.qq.com') || href.startsWith('#'))) return m;
    return text;
  });
}

// 上传本地图片 → cdn_url(需 meta.ticket/userName/svrTime/token)
async function uploadImage(cookieStr, meta, imgPath, log) {
  try {
    const buf = fs.readFileSync(imgPath);
    const ext = (path.extname(imgPath).slice(1).toLowerCase() || 'jpg');
    const mime = ext === 'png' ? 'image/png' : 'image/jpeg';
    const ts = Date.now();
    const fname = ts + '.' + ext;
    const blob = new Blob([buf], { type: mime });
    const form = new FormData();
    form.append('type', mime);
    form.append('id', String(ts));
    form.append('name', fname);
    form.append('lastModifiedDate', new Date().toString());
    form.append('size', String(buf.length));
    form.append('file', blob, fname);
    const seq = Date.now();
    const url = `https://mp.weixin.qq.com/cgi-bin/filetransfer?action=upload_material&f=json&scene=8&writetype=doublewrite&groupid=1&ticket_id=${encodeURIComponent(meta.userName)}&ticket=${encodeURIComponent(meta.ticket)}&svr_time=${meta.svrTime}&token=${meta.token}&lang=zh_CN&seq=${seq}&t=${Math.random()}`;
    const r = await fetch(url, { method: 'POST', headers: HDRS(cookieStr), body: form });
    const j = await r.json();
    if (j.base_resp && j.base_resp.err_msg === 'ok' && j.cdn_url) { log('  图片已上传: ' + path.basename(imgPath)); return j.cdn_url; }
    log('  图片上传失败: ' + (j.base_resp && j.base_resp.err_msg || JSON.stringify(j).slice(0, 80))); return null;
  } catch (e) { log('  图片上传异常: ' + e.message.slice(0, 60)); return null; }
}

// progress.json 只存「可复核的草稿标识」，不存后台编辑页的 token/动作查询串：
//   `…/appmsg?t=media/appmsg_edit&…&token=REDACTED` 里的 token 是会话凭据，落盘即扩散。
//   appmsgid 保留下来（collect_links.py 用它标注草稿、人工回后台也能按 id 查）；编辑动作由人现开后台完成。
function draftAdminUrl(appMsgId) {
  return `https://mp.weixin.qq.com/cgi-bin/appmsg?appmsgid=${encodeURIComponent(String(appMsgId))}`;
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  const draft = opts.draft !== false;
  // 1029 C1：本适配器只有草稿接口（operate_appmsg sub=create/update），没有群发端点。
  // 旧实现收到 --publish 仍只存草稿、却返回 mode:'draft' 后由编排层记 done —— 静默假成功。
  // 群发一律人工；这里明确拒绝，让报告如实显示失败而不是"已发布"。
  if (!draft) {
    throw new Error('公众号 v4 只支持草稿（--draft），没有群发接口；--publish 会静默落草稿，已拒绝。请用 --draft，群发人工完成');
  }
  log('公众号 v4(API 模式,草稿)…');
  const cookieStr = await getCookies(page);
  log('拿到 Cookie,长度 ' + cookieStr.length);

  // 1. checkAuth + 提取 meta(token/ticket/userName/svrTime)
  const homeRes = await fetch('https://mp.weixin.qq.com/', { method: 'GET', headers: HDRS(cookieStr) });
  const homeHtml = await homeRes.text();
  const tk = homeHtml.match(/data:\s*\{[\s\S]*?t:\s*["']([^"']+)["']/);
  const ticketM = homeHtml.match(/ticket:\s*["']([^"']+)["']/);
  const userNameM = homeHtml.match(/user_name:\s*["']([^"']+)["']/);
  const nickNameM = homeHtml.match(/nick_name:\s*["']([^"']+)["']/);
  const timeM = homeHtml.match(/time:\s*["'](\d+)["']/);
  if (!tk) throw new Error('公众号未登录(未提取到 token)');
  const meta = {
    token: tk[1],
    ticket: ticketM ? ticketM[1] : '',
    userName: userNameM ? userNameM[1] : '',
    nickName: nickNameM ? nickNameM[1] : '',
    svrTime: timeM ? Number(timeM[1]) : Math.floor(Date.now() / 1000)
  };
  log('登录态有效: ' + meta.nickName + ' (token 已提取)');

  // 2. 正文 HTML(去非微信外链)+ 图片(上传拿 cdn_url,按 <!--IMG:n--> 占位符穿插,无占位符则追加文末)
  //    无 item.html 时用公众号通用排版转换器（与 md2batch 同标准，见 AGENTS.md）
  let content = item.html || markdownToWechatHtml(item.content || '');
  content = stripExternalLinks(content);
  if (item.images && item.images.length) {
    log('上传 ' + item.images.length + ' 张配图…');
    const tags = [];
    for (let i = 0; i < item.images.length; i++) {
      if (opts.cancel) throw new Error('用户取消');
      const url = await uploadImage(cookieStr, meta, item.images[i], log);
      if (!url) continue;
      tags[i] = '<section style="text-align:center;margin:1.4em 0;"><img src="' + url + '" style="max-width:100%;height:auto;"/></section>';
    }
    const before = content;
    content = interleaveImages(content, tags);
    if (!/<!--\s*IMG\d+\s*-->/.test(before) && tags.filter(Boolean).length) log('  无占位符，已按段落穿插 ' + tags.filter(Boolean).length + ' 张图');
  }

  // 封面:上传 item.cover 作为封面(show_cover_pic0=1 + cdn_url0)
  let coverUrl = '';
  if (item.cover && fs.existsSync(item.cover)) {
    log('上传封面…');
    coverUrl = await uploadImage(cookieStr, meta, item.cover, log) || '';
    if (!coverUrl) log('  ⚠ 封面上传失败，将无封面');
  }

  // 3. 保存草稿（operate_appmsg，字段同官方编辑器提交）
  //    item.appMsgId 传入已有草稿 ID → sub=update 原地更新（不新建重复），否则 create
  const isUpdate = !!item.appMsgId;
  log(isUpdate ? '调用 operate_appmsg(sub=update) appMsgId=' + item.appMsgId : '调用 operate_appmsg(sub=create)…');
  const fd = new URLSearchParams({
    token: meta.token, lang: 'zh_CN', f: 'json', ajax: '1', random: String(Math.random()),
    AppMsgId: isUpdate ? String(item.appMsgId) : '', count: '1', data_seq: '0', operate_from: 'Chrome', isnew: '0',
    ad_video_transition0: '', can_reward0: '0', related_video0: '', is_video_recommend0: '-1',
    title0: item.title, author0: (item.author || '东莞示例企业A'), writerid0: '0', fileid0: '', digest0: item.summary || '', auto_gen_digest0: item.summary ? '0' : '1',
    content0: content, sourceurl0: '', need_open_comment0: '1', only_fans_can_comment0: '0',
    cdn_url0: coverUrl, cdn_235_1_url0: coverUrl, cdn_1_1_url0: coverUrl, cdn_url_back0: coverUrl, crop_list0: '',
    music_id0: '', video_id0: '', voteid0: '', voteismlt0: '', supervoteid0: '',
    cardid0: '', cardquantity0: '', cardlimit0: '', vid_type0: '', show_cover_pic0: coverUrl ? '1' : '0',
    shortvideofileid0: '', copyright_type0: '0', releasefirst0: '', platform0: '',
    reprint_permit_type0: '', allow_reprint0: '', allow_reprint_modify0: '', original_article_type0: '',
    ori_white_list0: '', free_content0: '', fee0: '0', ad_id0: '', guide_words0: '',
    is_share_copyright0: '0', share_copyright_url0: '', source_article_type0: '',
    reprint_recommend_title0: '', reprint_recommend_content0: '', share_page_type0: '0',
    share_imageinfo0: '{"list":[]}', share_video_id0: '', dot0: '{}', share_voice_id0: '',
    insert_ad_mode0: '', categories_list0: '[]'
  });
  const saveRes = await fetch(`https://mp.weixin.qq.com/cgi-bin/operate_appmsg?t=ajax-response&sub=${isUpdate ? 'update' : 'create'}&type=77&token=${meta.token}&lang=zh_CN`, {
    method: 'POST',
    headers: HDRS(cookieStr, { 'Content-Type': 'application/x-www-form-urlencoded' }),
    body: fd
  });
  const res = await saveRes.json().catch(() => ({}));
  log('operate_appmsg → appMsgId=' + (res.appMsgId || '无') + ' ret=' + (res.ret !== undefined ? res.ret : (res.base_resp && res.base_resp.ret)));
  if (res.appMsgId) {
    log('✅ 公众号草稿成功 appMsgId=' + res.appMsgId);
    return { url: draftAdminUrl(res.appMsgId), articleId: res.appMsgId, mode: 'draft', api: 'v4' };
  }
  const ret = res.ret !== undefined ? res.ret : (res.base_resp && res.base_resp.ret);
  throw new Error('公众号 operate_appmsg 失败(ret=' + ret + '): ' + JSON.stringify(res).slice(0, 200));
}

async function probe(page, log) {
  const cookieStr = await getCookies(page);
  const r = await fetch('https://mp.weixin.qq.com/', { method: 'GET', headers: HDRS(cookieStr) });
  const h = await r.text();
  const tk = h.match(/data:\s*\{[\s\S]*?t:\s*["']([^"']+)["']/);
  const nk = h.match(/nick_name:\s*["']([^"']+)["']/);
  // API 级验证：公众号是双层会话——页面 cookie 可能还活着（home 页有 token/nick_name），
  // 但发文接口的 session 已过期（operate_appmsg 返 200003）。用只读的 appmsg 列表接口实调一次，
  // base_resp.ret=0 才算真正可用（0831 检测误报已授权的修复）
  let apiRet = null;
  if (tk) {
    try {
      const ar = await fetch(`https://mp.weixin.qq.com/cgi-bin/appmsg?action=list_ex&begin=0&count=1&query=&token=${tk[1]}&lang=zh_CN&f=json`, { method: 'GET', headers: HDRS(cookieStr) });
      const aj = await ar.json().catch(() => null);
      apiRet = aj && aj.base_resp ? aj.base_resp.ret : null;
    } catch (e) { apiRet = 'err:' + String(e.message).slice(0, 30); }
  }
  const ok = !!tk && apiRet === 0;
  log('公众号 v4 checkAuth:', ok ? ('API 会话有效 ' + (nk ? nk[1] : '')) : ('会话无效(apiRet=' + apiRet + ')'));
  return { hasToken: ok, apiRet, nickName: nk ? nk[1] : '' };
}

module.exports = { publish, probe, draftAdminUrl, name: 'weixin' };
