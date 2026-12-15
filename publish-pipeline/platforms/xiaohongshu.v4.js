// platforms/xiaohongshu.v4.js —— 小红书发布适配器 v4(creator 后台 UI 自动化)
// 流程参考 OpenCLI clis/xiaohongshu/publish.js（creator.xiaohongshu.com 图文笔记）：
//   打开发布页(直跳图文) → 选图文 tab → input[type=file] 传图 → 填标题(≤20字)/正文(≤1000字)
//   → 发布(发布/发布笔记) 或 存草稿(存草稿/暂存离开)；xhs-publish-btn web component 兜底
// 小红书笔记必须至少 1 张图；标题硬限 20 字，超长自动截断
// 仅支持图文笔记(target=image);长文模式(target=article)未实现,已从本版移除
// 接口契约:publish(page, item, cfg, log, outDir, opts),opts.draft !== false 即存草稿

const fs = require('fs');
const path = require('path');
const { sleep, firstVisible } = require('../lib/adapter-kit');   // 同构工具唯一正本（0917 收编；stripHtml 行为有别、仍留本地）
// 1102 B2：成功与链接判据收在 lib/xhs-result.js（旧实现硬编码 /publish/success 当文章链接）。
const xhsResult = require('../lib/xhs-result');

const PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish?from=menu_left&target=image';
const NOTE_MANAGER_URL = 'https://creator.xiaohongshu.com/new/note-manager';
const TITLE_SELECTORS = [
  '[contenteditable="true"][placeholder*="标题"]',
  '[contenteditable="true"][placeholder*="赞"]',
  'input[placeholder*="标题"]',
  'input[placeholder*="title" i]',
  '[contenteditable="true"][class*="title"]',
  'input[maxlength="20"]'
];
const BODY_SELECTORS = [
  '[contenteditable="true"][class*="content"]',
  'div[contenteditable="true"][class*="editor"]',
  '#post-textarea',
  '.ql-editor[contenteditable="true"]',
  'div[contenteditable="true"]'
];

function stripHtml(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

// sleep/firstVisible —— 0917 起由 lib/adapter-kit 提供（原为本地逐字拷贝）

async function fillField(page, selectors, value, label, log) {
  const loc = await firstVisible(page, selectors, 12000);
  if (!loc) throw new Error('小红书未找到' + label + '输入框(选择器可能过时)');
  await loc.click().catch(() => {});
  // contenteditable 用 fill 也能写入；input 用 fill
  await loc.fill(value).catch(async () => {
    await loc.type(value);
  });
  log('  已填写' + label + ' (' + value.length + ' 字)');
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  const draft = opts.draft !== false;
  log('小红书 v4(UI 模式,' + (draft ? '草稿' : '发布') + ')…');

  // 小红书笔记必须带图
  const imgs = (Array.isArray(item.images) ? item.images : []).filter((p) => p && fs.existsSync(p));
  if (!imgs.length) throw new Error('小红书笔记必须至少 1 张图片(item.images),请提供本地图片路径');
  if (imgs.length > 9) imgs.length = 9;

  const title = String(item.title || '').slice(0, 20);
  const body = stripHtml(item.content || item.html || '').slice(0, 1000);
  if (!body) throw new Error('小红书正文为空');

  // 1. 打开发布页(直跳图文)
  await page.goto(PUBLISH_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(3000);
  const curUrl = page.url();
  if (!/creator\.xiaohongshu\.com/.test(curUrl)) {
    throw new Error('blocked:小红书登录态失效(被重定向到 ' + curUrl.slice(0, 60) + '),请重新授权');
  }
  // 会话失效时页面停留在登录表单
  const loginForm = await page.locator('img[src*="login"], text=扫码登录').count().catch(() => 0);
  if (loginForm > 0) throw new Error('blocked:小红书登录态失效,请到授权中心重新授权');

  // 2. 选「图文」tab(如出现)
  const tab = page.locator('div,li,span').filter({ hasText: /^上传图文$|^图文$/ }).filter({ visible: true }).first();
  if (await tab.count().catch(() => 0)) {
    await tab.click().catch(() => {});
    log('  已选图文 tab');
  }
  await sleep(2000);

  // 3. 传图(file input 通常是隐藏元素,不做 visible 过滤;setInputFiles 直喂)
  let fileInput = page.locator('input[type="file"]').first();
  if (!(await fileInput.count().catch(() => 0))) {
    // 极端情况:input 懒挂载,点一下上传位触发挂载
    await page.locator('[class*=upload], [class*=drag], [class*=select]').filter({ visible: true }).first().click().catch(() => {});
    await sleep(1500);
    fileInput = page.locator('input[type="file"]').first();
  }
  if (!(await fileInput.count().catch(() => 0))) throw new Error('小红书未找到图片上传入口');
  await fileInput.setInputFiles(imgs);
  log('  已上传 ' + imgs.length + ' 张图片,等待处理…');
  await sleep(5000);
  // 1029 C12：固定 sleep 后直接发布，图还没处理完也会提交。能识别到缩略图容器时轮询数量；
  // 识别不到（页面改版/选择器不匹配）只告警，不误判失败。
  const countThumbs = () => page.evaluate(() => document.querySelectorAll(
    '.img-container, .upload-item, .preview-item, .thumbnail-item, [class*=img-item]'
  ).length).catch(() => 0);
  let thumbN = await countThumbs();
  if (thumbN > 0) {
    for (let i = 0; i < 30 && thumbN < imgs.length; i++) {
      await sleep(2000);
      thumbN = await countThumbs();
    }
    if (thumbN < imgs.length) {
      throw new Error(`小红书图片未处理完（缩略图 ${thumbN}/${imgs.length}），已停止发布；请检查图片格式/大小后重试`);
    }
    log(`  缩略图数量确认: ${thumbN}/${imgs.length}`);
  } else {
    log('  ⚠ 未识别到缩略图容器，跳过数量校验（仍按页面成功标记判结果）');
  }

  // 4. 填标题/正文
  await fillField(page, TITLE_SELECTORS, title, '标题', log);
  await fillField(page, BODY_SELECTORS, body, '正文', log);
  await sleep(1000);

  // 正文填完按 Esc,关闭 # 话题建议下拉(避免遮挡按钮)
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(500);

  // 5. 发布或存草稿(触发层完整照搬 OpenCLI clis/xiaohongshu/publish.js 的 Step7/8)
  //    路径1:xhs-publish-btn web component 方法(发布=_onPublish系/存草稿=_onSave系)
  //    路径2:按钮文本匹配(发布/发布笔记 或 暂存离开/存草稿)
  //    存草稿兜底:「离开-保存」流程 + 自动保存检测
  const methodNames = draft
    ? ['_onSave', '_onSaveDraft', '_onDraft']
    : ['_onPublish', 'onPublish', '_onSubmit', '_handlePublish'];
  const labels = draft ? ['暂存离开', '存草稿'] : ['发布', '发布笔记'];
  await sleep(2000);
  let action = { ok: false };
  for (let round = 0; round < 2 && !action.ok; round++) {
    if (round) await sleep(2500);
    action = await page.evaluate((cfg) => {
      const { methodNames, labels } = cfg;
      const isVisible = (el) => {
        if (!el || el.offsetParent === null) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      // 路径 1:web component 方法(xhs-publish-btn 主机,多个主机逐个试,不因单个抛错中断)
      const hosts = Array.from(document.querySelectorAll('xhs-publish-btn')).filter(isVisible);
      for (const host of hosts) {
        for (const name of methodNames) {
          if (typeof host[name] !== 'function') continue;
          try { host[name](); return { ok: true, via: 'method:' + name }; } catch (err) {}
        }
      }
      // 路径 2:按钮文本匹配
      for (const btn of document.querySelectorAll('button, [role="button"]')) {
        const t = (btn.innerText || btn.textContent || '').trim();
        if (labels.some((l) => t === l || t.includes(l)) && isVisible(btn) && !btn.disabled) {
          btn.click();
          return { ok: true, via: 'click:' + t };
        }
      }
      return { ok: false, hosts: hosts.length };
    }, { methodNames, labels });
  }
  log('  触发动作:', JSON.stringify(action));

  // 风控扫码验证:发布可能触发「扫码验证」弹窗(新会话/自动化上下文常见)。
  // 检测到弹窗时等待人工在可见窗口扫码(最长 120s),弹窗消失后重点一次发布。
  if (!draft) {
    let sawQr = false;
    for (let i = 0; i < 60; i++) {
      const hasQr = await page.evaluate(() => /扫码验证/.test(document.body.innerText || '')).catch(() => false);
      if (!hasQr) break;
      sawQr = true;
      if (i === 0) log('  ⚠ 检测到「扫码验证」弹窗,请在可见窗口用小红书APP扫码(最长等待120s)…');
      await sleep(2000);
    }
    // 1029 C2：只有确实出现过扫码验证才重点一次。旧实现无条件重试，首次已受理时会二次提交。
    if (sawQr) {
      const reClicked = await page.evaluate((names) => {
        for (const host of Array.from(document.querySelectorAll('xhs-publish-btn'))) {
          for (const name of names) {
            if (typeof host[name] === 'function') { try { host[name](); return 'method:' + name; } catch (e) {} }
          }
        }
        for (const btn of document.querySelectorAll('button, [role="button"]')) {
          const t = (btn.innerText || btn.textContent || '').trim();
          if ((t === '发布' || t.includes('发布')) && btn.offsetParent !== null && !btn.disabled) { btn.click(); return 'click:' + t; }
        }
        return null;
      }, ['_onPublish', 'onPublish', '_onSubmit', '_handlePublish', '发布', '发布笔记']).catch(() => null);
      if (reClicked) log('  验证后重试发布:', reClicked);
      await sleep(2000);
    }
  }

  // 存草稿兜底(OpenCLI 同款):a) 离开-保存流程 b) 自动保存检测
  if (!action.ok && draft) {
    const leaveTriggered = await page.evaluate(() => {
      for (const btn of document.querySelectorAll('button, [role="button"], div, span')) {
        const t = (btn.innerText || btn.textContent || '').trim();
        if (['返回', '关闭', '取消', '离开'].some((l) => t === l || t.includes(l)) && btn.offsetParent !== null) {
          btn.click();
          return true;
        }
      }
      return false;
    }).catch(() => false);
    if (leaveTriggered) {
      await sleep(1000);
      const saved = await page.evaluate((saveLabels) => {
        for (const btn of document.querySelectorAll('button, [role="button"]')) {
          const t = (btn.innerText || btn.textContent || '').trim();
          if (saveLabels.some((l) => t === l || t.includes(l)) && btn.offsetParent !== null && !btn.disabled) {
            btn.click();
            return true;
          }
        }
        return false;
      }, ['暂存离开', '存草稿', '保存草稿']).catch(() => false);
      if (saved) { action = { ok: true, via: 'leave-save-fallback' }; log('  走「离开-保存」兜底成功'); }
    }
    if (!action.ok) {
      await sleep(2000);
      const autoSaved = await page.evaluate(() => {
        const markers = ['草稿箱(', '保存于', '编辑于'];
        for (const el of document.querySelectorAll('*')) {
          const text = (el.innerText || el.textContent || '').trim();
          if (text && markers.some((m) => text.includes(m))) return true;
        }
        return false;
      }).catch(() => false);
      if (autoSaved) { action = { ok: true, via: 'auto-save' }; log('  检测到自动保存标记'); }
    }
  }

  // 6. 确认结果(OpenCLI Step8 同款):成功标志文案 或 离开发布页
  await sleep(4000);
  const successMarkers = draft
    ? ['草稿已保存', '暂存成功', '保存成功', '保存于', '图文笔记(']
    : ['发布成功', '上传成功'];
  const finalUrl = page.url();
  const successMsg = await page.evaluate((markers) => {
    for (const el of document.querySelectorAll('*')) {
      if (el.tagName === 'STYLE' || el.tagName === 'SCRIPT') continue;
      const text = (el.innerText || '').trim();
      if (text.length > 200) continue;
      if (el.children.length === 0 && markers.some((m) => text.includes(m))) return text;
    }
    return '';
  }, successMarkers).catch(() => '');
  // 1102 B2：成功判据收进 lib/xhs-result.js——离开编辑页 ≠ 成功。
  //   旧实现 `isSuccess = action.ok && (successMsg || navigatedAway)` 把「被带回主页」也记成功；
  //   链接还硬编码成 /publish/success（不是任何一篇笔记）。
  const verdict = xhsResult.decide({
    draft, actionOk: action.ok, finalUrl, successMsg,
  });
  const verb = draft ? '暂存成功' : '发布成功';
  if (outDir) {
    try { await page.screenshot({ path: path.join(outDir, 'xhs_' + (draft ? 'draft_' : 'pub_') + item.id + '_' + Date.now() + '.png') }); } catch (e) {}
  }
  if (!verdict.ok) {
    const why = {
      'kicked-out': '被踢到登录/验证/错误页',
      'no-action': '未检测到发布动作',
      'left-to-unknown': '离开了编辑页但没有成功标志（可能被带回主页）',
    }[verdict.reason] || verdict.reason;
    throw new Error('小红书' + verb + '未能确认：' + why + '（URL: ' + finalUrl.slice(0, 120) + '）');
  }
  log('  ✅ ' + verb + '确认:', successMsg.slice(0, 60) || ('成功路由 → ' + finalUrl.slice(0, 60)));
  // 链接：草稿没有公开链接；正式发布去笔记管理页取 noteId。取不到就留空并标 link-unavailable，
  // 宁可让交付底账报「缺公开链接」，也不写一个假的（旧实现整平台假绿的源头）。
  let link = { url: '', articleId: null, linkUnavailable: true };
  if (!draft) {
    const note = await findLatestNote(page, item, log);
    link = xhsResult.linkFields(note);
    if (link.linkUnavailable) {
      log('  ⚠ 未取到 noteId：本次不写链接（link-unavailable），请人工到笔记管理页核对');
    }
  }
  log(draft ? '✅ 小红书草稿已提交' : '✅ 小红书已提交发布');
  return {
    url: link.url, articleId: link.articleId, mode: draft ? 'draft' : 'publish', api: 'v4',
    linkUnavailable: link.linkUnavailable || undefined,
  };
}

/** 笔记管理页取最新一条（优先标题相同）的 noteId；失败返回空，由调用方标 link-unavailable。 */
async function findLatestNote(page, item, log) {
  try {
    await page.goto(NOTE_MANAGER_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(4000);
    const candidates = await page.evaluate(() => Array.from(
      document.querySelectorAll('a[href*="/note/"], a[href*="noteId="]'))
      .map((a) => {
        const box = a.closest('li, tr, [class*="item"], [class*="note"]') || a;
        return { href: a.href || '', text: (box.innerText || a.innerText || '').trim().slice(0, 200) };
      })
      .slice(0, 40)).catch(() => []);
    const picked = xhsResult.pickNote(candidates, item && item.title);
    if (picked.noteId) log('  笔记管理页取到 noteId: ' + picked.noteId + '（依据: ' + picked.reason + '）');
    return picked;
  } catch (e) {
    log('  ⚠ 打开笔记管理页失败：' + String(e.message || e).slice(0, 60));
    return { noteId: '', url: '', reason: 'error' };
  }
}

// probe:打开 creator 首页看是否被踢回登录(quickCheck 二段验证用)
async function probe(page, log) {
  await page.goto('https://creator.xiaohongshu.com/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(3000);
  const url = page.url();
  const loggedIn = /creator\.xiaohongshu\.com/.test(url) && !/login|signin/i.test(url);
  log('小红书 v4 checkAuth:', loggedIn ? '已登录' : '未登录(' + url.slice(0, 60) + ')');
  return { loggedIn };
}

module.exports = { publish, probe, name: 'xiaohongshu' };
