// platforms/weibo.v4.js —— 微博图文(带图微博)发布适配器 v4(页面内 fetch 直调 API)
// 2026-09-09 接入。旧 _disabled\weibo.v4.js（0917 归档到 _archive\202609\arch-fix-20260916\platforms-retired\） 是「头条文章」(card.weibo.com 草稿),口径不同;
// 本版为普通带图微博:发布走页面上下文 fetch(同源、原生 TLS/凭据,规避纯 HTTP 的指纹风控):
//   登录校验: GET weibo.com/ajax/user/info (ok==1 且 data.id 即有效)
//   图片上传: POST picupload.weibo.com/interface/pic_upload.php(blob 直传→data.pics.pic_1.pid,
//             旧适配器已实测可用的通道;失败降级 weibo.com/ajax/statuses/uploadPic multipart)
//   发布:    POST weibo.com/ajax/statuses/update(form-urlencoded;pic_id 逗号分隔;头 x-xsrf-token
//             取自 Cookie XSRF-TOKEN 现读现用——该 token 会轮换,绝不缓存)
//   正文:    md/HTML 剥离为纯文本(≤2000 字),1-9 张图;网页版无草稿箱→仅支持直发
// ⚠ PC 新设备登录必触发短信验证且不入受信设备(官方口径)→Cookie 失效只能人工重授权,
//   Cookie 里 ALF 内含过期时间戳可供巡检提前告警
// 调研与来源: 产物库/文档/发布中心-抖音快手微博图文接入调研与实现方案-20260909.md
// 接口契约: publish(page, item, cfg, log, outDir, opts)

const fs = require('fs');
const path = require('path');
const { sleep, getCookies: cookiesOf } = require('../lib/adapter-kit');   // 0917 收编：同构工具唯一正本
const DOMAIN = 'weibo.com';
const getCookies = (page) => cookiesOf(page, DOMAIN);

function cookieValue(cookieStr, name) {
  const hit = cookieStr.split(/;\s*/).find((c) => c.startsWith(name + '='));
  return hit ? decodeURIComponent(hit.slice(name.length + 1)) : '';
}

const HDRS = (cookieStr, extra = {}) => ({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/203.0.113.10 Safari/537.36',
  'accept': 'application/json, text/plain, */*',
  'Origin': 'https://weibo.com',
  'Referer': 'https://weibo.com/',
  'Cookie': cookieStr,
  ...extra
});

// generateReqId: base64url(uid&timestamp) 补到 43 位(旧适配器同款)
function generateReqId(uid) {
  const input = `${uid}&${Date.now()}`;
  const base64 = Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let result = base64;
  while (result.length < 43) result += chars.charAt(Math.floor(Math.random() * chars.length));
  return result.slice(0, 43);
}

// 上传单张图 → pid。通道1 pic_upload.php(blob 直传,旧适配器实测可用);通道2 uploadPic(multipart)
async function uploadImage(cookieStr, uid, imgPath, log) {
  let buf;
  try { buf = fs.readFileSync(imgPath); } catch (e) { log('  图片读取失败: ' + e.message.slice(0, 60)); return null; }
  const ext = (path.extname(imgPath).slice(1).toLowerCase() || 'jpg');
  const mime = ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : 'image/jpeg');
  // 通道 1:pic_upload.php
  try {
    const reqId = generateReqId(uid);
    const url = `https://picupload.weibo.com/interface/pic_upload.php?app=miniblog&s=json&p=1&data=1&url=&markpos=1&logo=0&nick=&file_source=4&_rid=${reqId}`;
    const r = await fetch(url, { method: 'POST', headers: HDRS(cookieStr), body: new Blob([buf], { type: mime }) });
    const j = await r.json();
    const pid = j.data && j.data.pics && j.data.pics.pic_1 && j.data.pics.pic_1.pid;
    if (pid) { log('  图片已上传(pic_upload): ' + path.basename(imgPath) + ' pid=' + pid); return pid; }
    log('  pic_upload 未返回 pid: ' + JSON.stringify(j).slice(0, 120));
  } catch (e) { log('  pic_upload 异常: ' + e.message.slice(0, 60)); }
  // 通道 2:uploadPic
  try {
    const form = new FormData();
    form.append('pic', new Blob([buf], { type: 'application/octet-stream' }), path.basename(imgPath));
    const r = await fetch('https://weibo.com/ajax/statuses/uploadPic', {
      method: 'POST',
      headers: { ...HDRS(cookieStr), 'x-xsrf-token': cookieValue(cookieStr, 'XSRF-TOKEN') },
      body: form
    });
    const j = await r.json();
    let pid = j.pic_id || (j.data && j.data.pics && j.data.pics.pic_1 && j.data.pics.pic_1.pid);
    if (!pid && j.data && j.data.pics) {
      const first = Object.values(j.data.pics)[0];
      if (first && first.pid) pid = first.pid;
    }
    if (pid) { log('  图片已上传(uploadPic): ' + path.basename(imgPath) + ' pid=' + pid); return pid; }
    log('  uploadPic 未返回 pid: ' + JSON.stringify(j).slice(0, 120));
  } catch (e) { log('  uploadPic 异常: ' + e.message.slice(0, 60)); }
  return null;
}

// md/HTML → 微博纯文本(图片占位符不留;链接只留文字;标题井号/加粗/代码围栏剥掉)
function toPlainText(s) {
  return String(s || '')
    .replace(/<!--IMG\d+-->/g, '')
    .replace(/```[a-zA-Z0-9]*\n?/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  if (opts.draft !== false) throw new Error('blocked:微博网页版无草稿箱,该平台仅支持直发(--publish / 批量发布不勾「存草稿」)');
  if (opts.cancel) throw new Error('用户取消');
  log('微博 v4(图文直发)…');

  const imgs = (Array.isArray(item.images) ? item.images : []).filter((p) => p && fs.existsSync(p));
  if (!imgs.length) throw new Error('blocked:微博图文必须至少 1 张配图(item.images),请检查企业配图库');
  if (imgs.length > 9) imgs.length = 9;
  const content = toPlainText(item.content || item.html || '');
  if (!content) throw new Error('blocked:微博正文为空');
  if (content.length > 2000) throw new Error('blocked:微博正文 ' + content.length + ' 字超 2000 上限,请创作侧出短版后再发');

  // 1. 打开微博首页,校验登录态 + 取 uid
  // ⚠ 0910 实测:未登录时 weibo.com 整站不跳转、落在 newlogin 原地渲染登录面板(必判)
  await page.goto('https://weibo.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(4000);
  if (/passport\.weibo\.com|\/login\.php|newlogin|signin/i.test(page.url())) {
    throw new Error('blocked:微博登录态失效(被重定向到 ' + page.url().slice(0, 60) + '),请到授权中心重新授权');
  }
  // 0910：uid 改走 statuses/config?type=uid（原 /ajax/user/info 已 404 下线）。
  // 该接口未登录也返回游客 uid,但上方 newlogin URL 校验已先行拦截未登录场景
  const uid = await page.evaluate(async () => {
    try {
      const r = await fetch('https://weibo.com/ajax/statuses/config?type=uid', { credentials: 'include' });
      const j = await r.json();
      return (j && j.ok === 1 && j.data) ? String(j.data) : '';
    } catch (e) { return ''; }
  }).catch(() => '');
  if (!uid) throw new Error('blocked:微博会话未确认(/ajax/user/info 无 uid),请到授权中心重新授权');
  log('  登录态有效 uid=' + uid);

  // 2. Node 侧上传图片拿 pid(pic_upload.php 主通道 + uploadPic 降级)
  const cookieStr = await getCookies(page);
  const picIds = [];
  for (const img of imgs) {
    if (opts.cancel) throw new Error('用户取消');
    const pid = await uploadImage(cookieStr, uid, img, log);
    if (pid) picIds.push(pid); else log('  ⚠ 图片上传失败跳过: ' + path.basename(img));
  }
  if (!picIds.length) throw new Error('微博图片上传全部失败(登录态/图片格式?),中止发布');

  // 0911：dryRun —— 只跑「登录校验 + 取 uid + 传图」三步就返回，不提交发布。
  // 微博网页版没有草稿箱（0911 三次探测定论，见 AGENTS.md 发布管线速记），
  // 需要一个「不产生公开内容」的链路自检入口时用这个开关（脚本 scripts/test-weibo-dryrun.js）。
  if (opts.dryRun) {
    log('  [dryRun] 已校验登录态并上传 ' + picIds.length + ' 张图，未提交发布');
    return { url: '', articleId: '', mode: 'dry-run', picIds };
  }

  // 3. 页面上下文提交发布(同源 fetch;x-xsrf-token 现读现用)
  const xsrf = cookieValue(cookieStr, 'XSRF-TOKEN');
  const res = await page.evaluate(async (p) => {
    try {
      const r = await fetch('https://weibo.com/ajax/statuses/update', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-xsrf-token': p.xsrf,
          'x-requested-with': 'XMLHttpRequest'
        },
        body: new URLSearchParams({
          content: p.content,
          pic_id: p.picIds.join(','),
          visible: '0',
          share_id: '',
          media: '{}',
          vote: '{}',
          st: p.xsrf
        }).toString()
      });
      const t = await r.text();
      try { return JSON.parse(t); } catch (e) { return { httpStatus: r.status, raw: t.slice(0, 200) }; }
    } catch (e) { return { evalError: String(e).slice(0, 120) }; }
  }, { content, picIds, xsrf });

  if (outDir) { try { await page.screenshot({ path: path.join(outDir, 'weibo_pub_' + item.id + '_' + Date.now() + '.png') }); } catch (e) {} }

  if (res && res.ok === 1) {
    const data = res.data || {};
    const mid = data.mblogid || data.id || '';
    const url = mid ? ('https://weibo.com/' + uid + '/' + mid) : ('https://weibo.com/u/' + uid);
    log('  ✅ 微博已发布 id=' + mid);
    return { url, articleId: String(mid || ''), mode: 'publish', api: 'v4' };
  }
  const msg = (res && (res.msg || res.message)) || JSON.stringify(res).slice(0, 200);
  if (/异常|频率|验证|登录|参数不合法|安全/.test(msg)) throw new Error('blocked:微博风控拦截: ' + msg);
  throw new Error('微博发布失败: ' + msg);
}

// probe:页面级判据——未登录访问 weibo.com 会被重定向到 weibo.com/newlogin,登录后停留在 weibo.com。
// ⚠ 0910 实测定论:API 端点判不了微博登录态——/ajax/user/info 已 404 下线(返回 200+404 页 HTML),
//   sideInterested/sidedetail/statuses/config 在游客态也一律 ok:1。页面 URL 是唯一可靠信号。
async function probe(page, log) {
  await page.goto('https://weibo.com/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(4000);
  const url = page.url();
  // weibo 未登录必被重定向到 newlogin(整站行为),故「非登录页 URL」即可判已登录
  const loggedIn = !/newlogin|passport\.weibo\.com|\/login\.php|signin/i.test(url);
  log('微博 v4 checkAuth: ' + (loggedIn ? '已登录' : '未登录(' + url.slice(0, 60) + ')'));
  return { loggedIn };
}

module.exports = {
  name: 'weibo',
  meta: { label: '微博', icon: '/icons/weibo.ico', capabilities: ['image_upload'] },
  publish, probe
};
