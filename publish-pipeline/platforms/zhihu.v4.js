// platforms/zhihu.v4.js —— 知乎发布适配器 v4(API-based,替代 v3 填表)
// 思路源自 Wechatsync 开源 adapter:复用浏览器 Cookie 直接调知乎官方 API
//   checkAuth:   GET  www.zhihu.com/api/v4/me(x-requested-with: fetch)
//   创建草稿:    POST zhuanlan.zhihu.com/api/articles/drafts {title, content:'', delta_time:0}
//   更新内容:    PATCH zhuanlan.zhihu.com/api/articles/{draftId}/draft {title, content}
//   正式发布:    POST www.zhihu.com/api/v4/content/publish（1013 起，与编辑器同一条端点）
//                └─ body.data.creationStatement = {disclaimer_type:'ai_creation', disclaimer_status:'open'}
//                   ＝「包含 AI 辅助创作」声明；旧的 PUT .../publish 不带该字段，只作回退
//                (草稿端点与时序参考开源 niudai/VSCode-Zhihu src/service/publish.service.ts)
//   草稿链接:    https://zhuanlan.zhihu.com/p/{draftId}/edit
// 优势:无 HMAC(仅 Cookie + x-requested-with),不受 Draft.js UI 改版/注入失败影响
// 接口与 v3 一致:publish(page, item, cfg, log, outDir, opts),opts.draft !== false 即存草稿
//   注:图片上传 API 较复杂(uploadImageByUrl + 二进制),v4 首发版正文用 item.html 已有图片 URL,
//      本地图片上传留待后续(item.images 本地路径暂跳过,正文图片建议用已上传的 URL)

//      本地配图:   POST api.zhihu.com/images(md5 登记) → OSS 直传 zhihu-pics-upload.zhimg.com → pic4.zhimg.com 外链
//      (链路参考 wechatsync 知乎驱动,research/wechatsync/zhihu.ts)

const crypto = require('crypto');
const fs = require('fs');
const { interleaveImages, markdownToBlocksHtml } = require('../lib/helpers');
const { getCookies: cookiesOf } = require('../lib/adapter-kit');   // 0917 收编：同构工具唯一正本
const DOMAIN = 'www.zhihu.com';
const getCookies = (page) => cookiesOf(page, DOMAIN);

const ZH_HEADERS = (cookieStr, extra = {}) => ({
  'x-requested-with': 'fetch',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  'Referer': 'https://zhuanlan.zhihu.com/write',
  'Cookie': cookieStr,
  ...extra
});

// 知乎内容转换(适配 Draft.js 编辑器格式,简化版)
function transformContent(html) {
  let r = html || '';
  // 图片 figure 包裹
  r = r.replace(/<img([^>]+)src="([^"]+)"([^>]*)>/gi, '<figure><img$1src="$2"$3></figure>');
  // 代码块格式
  r = r.replace(/<pre><code class="language-(\w+)">/gi, '<pre lang="$1"><code>');
  // 移除 style 属性(知乎编辑器会自动处理)
  r = r.replace(/\s*style="[^"]*"/gi, '');
  // 表格转知乎 Draft 格式（仅给 <table> 加 data-draft 属性，保留现有 thead/tbody 结构，避免嵌套错乱）
  r = r.replace(/<table[^>]*>/gi, '<table data-draft-node="block" data-draft-type="table" data-size="normal" data-row-style="normal">');
  return r;
}

// 1210：秒传/直传的键位判定抽成纯函数，夹具能直接钉住「拿不到 original_hash 就不拼外链」。
function pickObjectKey(uploadFile, resolvedHash) {
  if (!uploadFile) throw new Error('登记响应缺 upload_file');
  if (uploadFile.state === 1) {
    if (!resolvedHash) throw new Error('秒传图片未就绪（original_hash 缺失）');
    return resolvedHash;
  }
  return uploadFile.object_key;
}

function imageUrlFrom(objectKey, isGif) {
  const key = String(objectKey || '') + (isGif && !/\.gif$/i.test(String(objectKey || '')) ? '.gif' : '');
  if (!key || key === 'undefined' || key === 'null') throw new Error('图片对象键为空，拒绝拼外链');
  return 'https://pic4.zhimg.com/' + key;
}

// 上传本地图到知乎图床:md5 登记 → OSS 直传 → pic4.zhimg.com 外链(wechatsync 同款链路)
async function uploadZhihuImage(cookieStr, imgPath, log) {
  const buf = fs.readFileSync(imgPath);
  const imageHash = crypto.createHash('md5').update(buf).digest('hex');
  const regRes = await fetch('https://api.zhihu.com/images', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Cookie': cookieStr },
    body: JSON.stringify({ image_hash: imageHash, source: 'article' })
  });
  const reg = await regRes.json().catch(() => null);
  if (!reg || !reg.upload_file) throw new Error('登记失败 ' + JSON.stringify(reg).slice(0, 80));
  const uf = reg.upload_file;
  let objectKey = uf.state === 1 ? null : uf.object_key;
  if (uf.state === 1) {
    // 秒传:同 hash 图已存在,轮询拿到处理完成的 original_hash。
    // ⚠ 1210 事故：原实现 10 轮拿不到就 fall through，用 uf.object_key 拼 URL——
    //   秒传响应里 object_key 是空的，于是正文落成 https://pic4.zhimg.com/undefined（前台一张破图）。
    //   现在超时就抛（适配器会跳过这张并打日志），绝不用空键拼外链。
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const d = await (await fetch('https://api.zhihu.com/images/' + uf.image_id, {
        headers: {
          'Cookie': cookieStr,
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
          'x-requested-with': 'fetch',
        },
      })).json().catch(() => null);
      if (d && d.original_hash) { objectKey = d.original_hash; break; }
    }
  } else {
    const token = reg.upload_token;
    const contentType = /\.png$/i.test(imgPath) ? 'image/png' : (/\.gif$/i.test(imgPath) ? 'image/gif' : (/\.webp$/i.test(imgPath) ? 'image/webp' : 'image/jpeg'));
    const ossDate = new Date().toUTCString();
    const ossHeaders = { 'x-oss-date': ossDate, 'x-oss-security-token': token.access_token, 'x-oss-user-agent': 'aliyun-sdk-js/6.8.0' };
    const canonicalized = Object.keys(ossHeaders).sort().map((k) => k + ':' + ossHeaders[k]).join('\n') + '\n';
    const stringToSign = 'PUT\n\n' + contentType + '\n' + ossDate + '\n' + canonicalized + '/zhihu-pics/' + objectKey;
    const sig = crypto.createHmac('sha1', token.access_key).update(stringToSign).digest('base64');
    const putRes = await fetch('https://zhihu-pics-upload.zhimg.com/' + objectKey, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'Authorization': 'OSS ' + token.access_id + ':' + sig,
        'x-oss-date': ossDate,
        'x-oss-security-token': token.access_token,
        'x-oss-user-agent': 'aliyun-sdk-js/6.8.0'
      },
      body: buf
    });
    if (!putRes.ok) throw new Error('OSS 上传 ' + putRes.status);
  }
  const url = imageUrlFrom(pickObjectKey(uf, objectKey), /\.gif$/i.test(imgPath));
  log('  配图已上传: ' + imgPath.split(/[\\/]/).pop());
  return url;
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  // 1125 用户确认：知乎每日 2 篇 = 1 专栏 + 1 真实问题回答。
  // 回答项由 frontmatter `zhihuAnswerQuestion` 标记，走 zhihu-answer.js 的同一段页面逻辑；
  // 回答没有草稿态（平台只有发布），--draft 轮次里若还没发仍会真发，这是预期。
  if (item && item.zhihuAnswerQuestion) {
    const { answerOnPage } = require('../scripts/zhihu-answer.js');
    log('知乎回答模式：问题 ' + item.zhihuAnswerQuestion + '（不发专栏文章）');
    const r = await answerOnPage(page, {
      question: item.zhihuAnswerQuestion,
      text: item.content || '',
      link: item.zhihuAnswerLink || '',
      log,
    });
    return { url: r.url, mode: 'publish', aiDeclaration: r.aiDeclaration, answerId: r.answerId };
  }
  const draft = opts.draft !== false;
  log('知乎 v4(API 模式,' + (draft ? '草稿' : '发布') + ')…');
  const cookieStr = await getCookies(page);
  log('拿到 Cookie,长度 ' + cookieStr.length);

  // 1. checkAuth
  const meRes = await fetch('https://www.zhihu.com/api/v4/me', { method: 'GET', headers: ZH_HEADERS(cookieStr) });
  const meJson = await meRes.json().catch(() => ({}));
  if (!meJson.id) throw new Error('知乎未登录: ' + JSON.stringify(meJson).slice(0, 150));
  log('登录态有效: ' + (meJson.name || meJson.id));

  // 2. 创建草稿(拿 draftId)
  log('创建草稿…');
  const createRes = await fetch('https://zhuanlan.zhihu.com/api/articles/drafts', {
    method: 'POST',
    headers: ZH_HEADERS(cookieStr, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ title: item.title, content: '', delta_time: 0 })
  });
  const createText = await createRes.text();
  if (!createRes.ok) throw new Error('创建草稿失败: ' + createRes.status + ' - ' + createText.slice(0, 150));
  let createData;
  try { createData = JSON.parse(createText); } catch { throw new Error('创建草稿响应非 JSON'); }
  if (!createData.id) throw new Error('创建草稿失败: 无 id');
  const draftId = createData.id;
  log('草稿已创建: ' + draftId);

  // 3. 正文 HTML(知乎用 HTML 非 markdown);有占位符按序替换,无占位符按段落均分穿插,退化为追加文末
  // 0911 定论（与 B 站同源）：md2batch 的 item.html（内联样式方言）块间夹裸换行，知乎编辑器把
  // 标签间换行渲染成多余空行（段间距偏大）。知乎正文一律用共享分块转换器（零裸换行），
  // item.html 仅在 content 为空时兜底。
  let content = item.content ? markdownToBlocksHtml(item.content) : (item.html || '');
  content = transformContent(content);
  if (item.images && item.images.length) {
    log('上传 ' + item.images.length + ' 张配图…');
    const tags = [];
    for (let i = 0; i < item.images.length; i++) {
      if (opts.cancel) throw new Error('用户取消');
      try {
        const url = await uploadZhihuImage(cookieStr, item.images[i], log);
        if (!url) continue;
        tags[i] = '<figure><img src="' + url + '" data-actual-src="' + url + '"></figure>';
      } catch (e) { log('  配图[' + i + ']上传失败(跳过): ' + e.message.slice(0, 60)); }
    }
    const before = content;
    content = interleaveImages(content, tags);
    if (!/<!--\s*IMG\d+\s*-->/.test(before) && tags.filter(Boolean).length) log('  无占位符，已按段落穿插 ' + tags.filter(Boolean).length + ' 张图');
  }

  // 4. 更新草稿内容
  log('更新草稿内容…');
  const updateRes = await fetch(`https://zhuanlan.zhihu.com/api/articles/${draftId}/draft`, {
    method: 'PATCH',
    headers: ZH_HEADERS(cookieStr, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ title: item.title, content })
  });
  if (!updateRes.ok) { const t = await updateRes.text(); throw new Error('更新草稿失败: ' + updateRes.status + ' - ' + t.slice(0, 150)); }
  log('草稿内容已更新');

  const draftUrl = `https://zhuanlan.zhihu.com/p/${draftId}/edit`;

  // 5. 发布模式：走**编辑器同一条** POST /api/v4/content/publish，带 creationStatement＝「包含 AI 辅助创作」
  //    （官方治理细则 zhuanlan.zhihu.com/p/624717941 要求主动声明；请求体形状取自 1013 编辑器真实抓包件
  //     工具脚本/zhihu_ai_declaration_evidence_20261013.json（1013 抓包的入库副本），并用纯 API 在真实文章上复现成功）
  if (!draft) {
    log('提交正式发布（带「包含 AI 辅助创作」声明）…');
    const pubUrl = `https://zhuanlan.zhihu.com/p/${draftId}`;
    let pubRes, pubText;
    try {
      pubRes = await fetch('https://www.zhihu.com/api/v4/content/publish', {
        method: 'POST',
        headers: ZH_HEADERS(cookieStr, { 'Content-Type': 'application/json', 'Referer': draftUrl }),
        body: JSON.stringify(buildPublishBody({ draftId, title: item.title, content })),
      });
      pubText = await pubRes.text();
    } catch (e) { pubRes = { ok: false, status: 'ERR' }; pubText = String((e && e.message) || e); }
    const rejected = !pubRes.ok || /"code"\s*:\s*[^0\s]/.test(pubText || '');
    if (rejected) {
      log('  ⚠ 带声明的新端点未成（http ' + pubRes.status + ' ' + String(pubText).slice(0, 120) + '）→ 回退旧 PUT /publish');
      const old = await fetch(`https://zhuanlan.zhihu.com/api/articles/${draftId}/publish`, {
        method: 'PUT',
        headers: ZH_HEADERS(cookieStr, { 'Content-Type': 'application/json', 'Referer': draftUrl }),
        body: JSON.stringify({ commentPermission: 'anyone' }),
      });
      const oldText = await old.text();
      if (!old.ok) {
        // 发布接口可能触发知乎风控(审核/频率),错误信息带回给上层
        throw new Error('知乎发布失败: ' + old.status + ' - ' + oldText.slice(0, 200) + '（草稿已保存,可人工到 ' + draftUrl + ' 发布）');
      }
      // 回退成功＝这篇没有声明。必须如实上报，别让它混在「发布成功」里看不出来。
      log('⚠ 知乎已发布（旧端点回退）**未携带 AI 声明**，需人工到 ' + draftUrl + ' 补勾 articleId=' + draftId);
      return { url: pubUrl, articleId: draftId, mode: 'publish', api: 'v4', aiDeclaration: 'MISSING-fallback-legacy' };
    }
    log('✅ 知乎正式发布成功（含「包含 AI 辅助创作」声明）articleId=' + draftId);
    return { url: pubUrl, articleId: draftId, mode: 'publish', api: 'v4', aiDeclaration: AI_CREATION_STATEMENT.disclaimer_type };
  }

  log('✅ 知乎草稿成功 draftId=' + draftId);
  return { url: draftUrl, articleId: draftId, mode: 'draft', api: 'v4' };
}

async function probe(page, log) {
  const cookieStr = await getCookies(page);
  const r = await fetch('https://www.zhihu.com/api/v4/me', { method: 'GET', headers: ZH_HEADERS(cookieStr) });
  const j = await r.json().catch(() => ({}));
  log('知乎 v4 checkAuth:', j.id ? (j.name || j.id) : '未登录');
  return j;
}

/** 官方口径的声明体（1013）：编辑器里勾「包含 AI 辅助创作」时提交的就是这两个键值。 */
const AI_CREATION_STATEMENT = { disclaimer_type: 'ai_creation', disclaimer_status: 'open' };

// 知乎发布请求体：提成纯函数是为了能被测到（工具脚本/test_zhihu_ai_declaration.js）。
// 声明被改掉或漏掉时平台不会报错，文章就是「无声明」上线——所以这里当场自证。
function buildPublishBody({ draftId, title, content }) {
  const pbp = JSON.stringify({
    disclaimer_type: AI_CREATION_STATEMENT.disclaimer_type,
    disclaimer_status: AI_CREATION_STATEMENT.disclaimer_status,
    table_of_contents_enabled: false,
    content,
    title,
    commercial_report_info: { commercial_types: [] },
    commercial_zhitask_bind_info: null,
    canReward: false,
  });
  const body = {
    action: 'article',
    data: {
      publish: { traceId: `${Date.now()},${crypto.randomUUID()}` },
      extra_info: { publisher: 'pc', pc_business_params: pbp },
      draft: { disabled: 1, id: String(draftId), isPublished: true },
      commentsPermission: {},
      creationStatement: { ...AI_CREATION_STATEMENT },
      contentsTables: { table_of_contents_enabled: false },
      commercialReportInfo: { isReport: 0 },
      appreciate: { can_reward: false, tagline: '' },
      hybridInfo: {},
      hybrid: { html: content },
      title: { title },
    },
  };
  const cs = body.data.creationStatement;
  if (!cs || cs.disclaimer_type !== 'ai_creation' || cs.disclaimer_status !== 'open') {
    throw new Error('zhihu.buildPublishBody: creationStatement 缺失或不等于 ai_creation/open——宁可不发，也不发一篇「无声明」的稿');
  }
  return body;
}

module.exports = { publish, probe, name: 'zhihu', buildPublishBody, AI_CREATION_STATEMENT, pickObjectKey, imageUrlFrom, uploadZhihuImage };
