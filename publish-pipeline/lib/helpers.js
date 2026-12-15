// helpers.js —— 人类化动作 + 墙检测 + 等待人工解墙
const { getWorkArea } = require('./win-window');   // 0915: 判断窗口是否"装不下"要看真实工作区
function rnd(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 取 loc 当前实际内容（兼容 textarea/input/contenteditable），用于长度校验 + 补字
async function readValue(page, locator) {
  const expSel = await locator.evaluate(el => el.tagName + ':' + el.type + ':' + (el.isContentEditable || '0')).catch(() => '');
  return await locator.evaluate((el) => {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value || '';
    if (el.isContentEditable) return el.innerText || el.textContent || '';
    return el.innerText || el.textContent || '';
  }).catch(() => '').then(t => t.trim());
}

// 用原生 setter + input 事件强制写入（绕过 React 受控校验），用于人机输入失败的兜底
async function forceFillValue(page, locator, text) {
  return await page.evaluate(({ sel, val }) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
    if (setter) setter.call(el, val); else el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === val;
  }, { sel: await locator.evaluate(el => {
      // 转为可被 document.querySelector 识别的稳定 selector（属性越具体越好）
      const tag = el.tagName.toLowerCase();
      const cls = el.className && el.className.toString().split(' ').filter(Boolean).slice(0, 2).map(c => '.' + c.replace(/[^a-zA-Z0-9_-]/g, '\\$&')).join('') || '';
      const ph = el.placeholder ? `[placeholder="${el.placeholder.replace(/"/g, '\\"')}"]` : '';
      const ce = el.isContentEditable ? '[contenteditable="true"]' : '';
      return `${tag}${cls}${ph}${ce}`;
    }).catch(() => ''), val: text });
}

// 人工打字节奏 + 防丢字兜底：
// 1) 先按 burst 节奏填完（60-150ms/字符，300-900ms/段）
// 2) 等 600ms 后用 readValue 校验实际长度
// 3) 缺字：先 pressSequentially 补尾部（最常见丢末段）；仍缺则 forceFillValue 强制覆盖
async function humanType(page, locator, text, cfg, log) {
  await locator.click();
  await sleep(rnd(500, 1200));
  for (let i = 0; i < text.length; i += cfg.humanTypeCharsPerBurst) {
    const chunk = text.slice(i, i + cfg.humanTypeCharsPerBurst);
    await locator.pressSequentially(chunk, {
      delay: rnd(cfg.humanTypeKeyMinMs, cfg.humanTypeKeyMaxMs)
    });
    await sleep(rnd(cfg.humanTypeBurstGapMinMs, cfg.humanTypeBurstGapMaxMs));
  }
  // 防丢字校验
  await sleep(600);
  let actual = await readValue(page, locator);
  if (actual === text) return { ok: true, actual: text };
  // 轻修补：先尝试 pressSequentially 补尾部
  if (actual.length < text.length && actual.length >= text.length - 3) {
    const missing = text.slice(actual.length);
    if (missing) {
      await locator.click().catch(() => {});
      await sleep(300);
      await locator.pressSequentially(missing, { delay: rnd(cfg.humanTypeKeyMinMs, cfg.humanTypeKeyMaxMs) }).catch(async () => {
        // 失败兜底：forceFillValue 整段覆盖
        const ok = await forceFillValue(page, locator, text).catch(() => false);
        if (log) log('  humanType 补字失败，强制覆盖:', ok);
      });
      await sleep(500);
      actual = await readValue(page, locator);
    }
  }
  if (actual === text) return { ok: true, actual: text };
  // 还不对：forceFillValue 整段覆盖（极少数兜底）
  const ok = await forceFillValue(page, locator, text).catch(() => false);
  if (ok) await sleep(500);
  const finalVal = await readValue(page, locator);
  if (log) log(`  humanType 校验: 期望 "${text.slice(0,30)}${text.length>30?'...':''}"(${text.length}字) vs 实际 "${finalVal.slice(0,30)}${finalVal.length>30?'...':''}"(${finalVal.length}字) → ${finalVal === text ? '✅' : '⚠ 仍不等'}`);
  return { ok: finalVal === text, expected: text, actual: finalVal };
}

// 正文 HTML 注入：先 contenteditable 内试 execCommand insertHTML（ProseMirror 走解析路径，能正确渲染 <p> <strong> 等），再 fallback innerHTML
async function setRichBody(page, selector, html) {
  const ce = page.locator(selector).first();
  if (await ce.count() === 0) return 'no-editor';
  // 点击聚焦（ProseMirror 等编辑器需先聚焦）
  await ce.click().catch(() => {});
  await sleep(1200);
  // A) ProseMirror 优先：模拟 paste 事件，ProseMirror 通过 transformPasted 解析 HTML（保留 <p>/<strong> 等结构）
  const r1 = await page.evaluate(({ sel, h }) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.focus();
    const dt = new DataTransfer();
    dt.setData('text/html', h);
    dt.setData('text/plain', h.replace(/<[^>]+>/g, ''));
    const ok = el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    if (ok && (el.innerText || '').length > 50) return 'paste-ok';
    // 没生效就退到 execCommand insertHTML
    document.execCommand('selectAll', false, null);
    document.execCommand('insertHTML', false, h);
    return (el.innerText || '').length > 50;
  }, { sel: selector, h: html }).catch(() => false);
  if (r1) return r1 === 'paste-ok' ? 'paste-pm' : 'insertHTML';
  // B) 兜底：innerHTML（普通 contenteditable 可用，ProseMirror 会忽略结构但内容进）
  const r2 = await page.evaluate(({ sel, h }) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.focus();
    el.innerHTML = h;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return (el.innerText || '').length > 50;
  }, { sel: selector, h: html }).catch(() => false);
  return r2 ? 'innerHTML' : 'failed';
}

async function humanDelay(cfg) { await sleep(rnd(cfg.actionDelayMinMs, cfg.actionDelayMaxMs)); }

// 验证码 / 拦截探测：常见特征词 + 弹窗
const BLOCK_WORDS = ['验证码', 'captcha', '滑块', '安全验证', '操作频繁', '频率过快', '请稍后再试', '人机验证', '图形验证', '拖动滑块', '请完成验证', '异地登录', '账号或密码错误', '登录已过期'];
const LOGIN_REDIRECT_RE = /login|passport|register|auth\//i;
async function detectBlock(page) {
  return await page.evaluate(({ words, loginRe }) => {
    const t = (document.body.innerText || '').slice(0, 5000);
    const url = location.href;
    const hit = words.find(w => t.includes(w)) || null;
    const loginUrl = new RegExp(loginRe.source, loginRe.flags).test(url);
    const captchaEl = !!document.querySelector('[class*=captcha], [class*=geetest], [class*=slider], [class*=verify], [class*=Verify]');
    const loginForm = !!document.querySelector('input[type=password]');
    return {
      blocked: !!(hit || captchaEl) || (loginUrl && loginForm),
      reason: hit || (captchaEl ? 'captcha-element' : '') || (loginUrl && loginForm ? 'kicked-back-to-login' : ''),
      url,
      text: t.slice(0, 200)
    };
  }, { words: BLOCK_WORDS, loginRe: LOGIN_REDIRECT_RE }).catch(() => ({ blocked: false, reason: '', url: '', text: '' }));
}

// restoreWindowOnScreen：把屏幕外待命/最小化的实例窗口拉回屏内可见（0912）。
// 场景：实例启动即 -32000 屏幕外（driver.ensureChrome startMinimized 分支），平时不可见不打扰；
// 仅人机验证墙这类"必须人工操作"的场景调用，验证完成后无需归位（下轮发布重新拉起即屏外）。
async function restoreWindowOnScreen(page, log) {
  try {
    const session = await page.context().newCDPSession(page);
    const { windowId, bounds } = await session.send('Browser.getWindowForTarget');
    // 0915 修：原判据只认 < -10000（屏外待命用的 -32000），**漏掉"整块落在屏幕左外侧"**——
    // 实测微博授权窗坐标 -1410,0,-130,1100（右边缘都在 x<0，人看不见、只剩任务栏图标）却被判为正常、不拉回。
    // 本函数的语义是"必须让人看见"，屏幕上没有负坐标可言：只要 left/top 为负或最小化就归位到 (80,80)。
    // 0915 再补第三种「看得见但用不了」：**窗口比屏还大**（启动参数 --window-size=1440,2400，Chrome 夹到
    // ~1100 高仍高过 1080 屏，下边缘连同边框出屏，拖不动），位置判据对它无效 —— 按实测工作区比一比尺寸。
    // CDP 两步：最小化状态不接受 left/top，必须先恢复 normal 再定位；
    // bounds 参数必须嵌套传（{windowId, bounds:{...}}，扁平传法直接 Invalid parameters）。
    const wa = await getWorkArea();
    const minimized = bounds.windowState === 'minimized';
    const tooBig = !!wa && (bounds.width > wa.w || bounds.height > wa.h + 40);
    if (bounds.left < 0 || bounds.top < 0 || minimized || tooBig) {
      if (bounds.windowState !== 'normal') {
        await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      }
      await session.send('Browser.setWindowBounds', { windowId, bounds: { left: 80, top: 80, width: 1280, height: 960 } });
      if (log) log(`🪟 实例窗口已拉回屏内（原 ${bounds.left},${bounds.top}${minimized ? ' 且最小化' : ''}${tooBig ? ` 且尺寸 ${bounds.width}x${bounds.height} 装不下工作区 ${wa.w}x${wa.h}` : ''}）`);
    }
    await session.detach().catch(() => {});
  } catch (e) { /* 拉不回就保持原状，bringToFront 兜底 */ }
  try { await page.bringToFront(); } catch (e) {}
}

// parkWindowOffScreen：restoreWindowOnScreen 的镜像——把窗口停回屏幕外并最小化。
// 0912 时间分段窗口策略用：工作时间发布保持屏外待命（用户定「尽量别弹前台」）。
// 同样必须先恢复 normal 再移位再最小化（最小化态不接受 left/top，见 restoreWindowOnScreen 注释）。
async function parkWindowOffScreen(page, log) {
  try {
    const session = await page.context().newCDPSession(page);
    const { windowId, bounds } = await session.send('Browser.getWindowForTarget');
    if (bounds.windowState === 'minimized') {
      await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    }
    if (bounds.left > -10000 || bounds.top > -10000 || bounds.windowState === 'minimized') {
      await session.send('Browser.setWindowBounds', { windowId, bounds: { left: -32000, top: -32000 } });
      await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      if (log) log('🪟 实例窗口已停回屏幕外并最小化');
    }
    await session.detach().catch(() => {});
  } catch (e) { /* 停不回去就保持原状 */ }
}

// waitWhileBlocked：检测到墙时轮询等用户处理（不抛错，状态恢复就继续）
// opts.timeoutMs 默认 180000（3 分钟），opts.intervalMs 默认 5000
// opts.label 标签用于日志输出
// opts.screenshot 截图路径前缀（每 30 秒一张）
async function waitWhileBlocked(page, log, opts = {}) {
  const timeoutMs = opts.timeoutMs || 180000;
  const intervalMs = opts.intervalMs || 5000;
  const label = opts.label || '当前步骤';
  let firstDetect = true;
  const deadline = Date.now() + timeoutMs;
  let shotCounter = 0;
  while (Date.now() < deadline) {
    const r = await detectBlock(page);
    if (!r.blocked) {
      if (firstDetect) return { ok: true, resolved: true };   // 本来就没墙
      log(`✅ ${label} 人机验证已解除，继续执行（剩余时间 ${Math.round((deadline - Date.now())/1000)}s）`);
      return { ok: true, resolved: true };
    }
    if (firstDetect) {
      firstDetect = false;
      log(`⚠ ${label} 检测到墙: ${r.reason}`);
      log('⏸ 脚本暂停，请到弹出的 Edge 窗口手动完成（拖滑块 / 输验证码 / 重新登录）');
      log('   完成后此脚本会自动恢复，无需您操作 — 每 5 秒轮询一次页面状态');
      // 把窗口拉回屏内并置前台（实例可能屏外待命，先归位再 bringToFront）
      await restoreWindowOnScreen(page, log).catch(() => {});
    }
    await sleep(intervalMs);
    shotCounter++;
    if (shotCounter % 6 === 0 && opts.screenshot) {
      try { await page.screenshot({ path: `${opts.screenshot}_${Date.now()}.png` }); } catch (e) {}
    }
  }
  log(`❌ ${label} 等待人工解除超时（${Math.round(timeoutMs/1000)}s）`);
  return { ok: false, resolved: false, reason: 'human-resolve-timeout' };
}

// 封面添加按钮弹窗关闭（部分平台封面上传后弹"素材管理"确认面板，自动勾选 + 点确定/取消 + ESC 兜底；头条已停用，函数保留兼容）
async function closeToutiaoCoverModal(page) {
  // 1) 自动勾选"保存到我的素材"复选框（不勾会卡住"确定"按钮）
  try {
    await page.evaluate(() => {
      const labels = Array.from(document.querySelectorAll('label, span, div'));
      for (const lb of labels) {
        const txt = (lb.innerText || '').trim();
        if (!/保存到我的素材/.test(txt)) continue;
        // 找最近的 checkbox（label 一般紧邻 input[type=checkbox]）
        const wrap = lb.closest('label') || lb.parentElement || lb;
        const cb = wrap.querySelector('input[type=checkbox]') ||
                    (lb.previousElementSibling && lb.previousElementSibling.matches('input[type=checkbox]') ? lb.previousElementSibling : null);
        if (cb && !cb.checked) {
          cb.click();   // 用 click 比直接设 checked 更稳，能触发头条的状态更新
        } else if (cb && cb.checked) {
          // 已经勾上
        } else {
          // 没找到 cb，尝试点 label 自己（头条有时是自定义 checkbox）
          if (!/byte-checkbox-checked|is-checked|checked/.test(wrap.className || '')) {
            lb.click();
          }
        }
      }
    });
    await sleep(800);
  } catch (e) {}

  // 2) 点"确定"（头条底部红色按钮，勾选后激活）
  const confirmBtns = await page.locator('.byte-modal button:has-text("确定"), .byte-modal button.byte-btn-primary:has-text("确定"), button:has-text("确定")').all();
  for (const b of confirmBtns) {
    if (await b.count() > 0 && await b.isVisible().catch(() => false)) {
      await b.click({ force: true }).catch(() => {});
      await sleep(800);
    }
  }
  // 3) 没消的话点"取消"
  const cancelBtns = await page.locator('.byte-modal button:has-text("取消"), button:has-text("取消")').all();
  for (const b of cancelBtns) {
    if (await b.count() > 0 && await b.isVisible().catch(() => false)) {
      await b.click({ force: true }).catch(() => {});
      await sleep(800);
    }
  }
  // 4) ESC 兜底（头条 modal 通常监听 ESC）
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(1000);
  // 5) 还有 modal 就点右上角 ×
  const closeX = page.locator('.byte-modal button[class*=close], .byte-modal [aria-label*=关闭], [class*=modal] [class*=close]').first();
  if (await closeX.count() > 0 && await closeX.isVisible().catch(() => false)) {
    await closeX.click({ force: true }).catch(() => {});
    await sleep(800);
  }
}

// 封面选择：4 套路径覆盖各平台（百家号/搜狐等）
//   A) 封面添加按钮分支：直接点 .article-cover-add 触发平台弹窗，再点弹窗里的「本地上传」触发 filechooser
//   B) 直接 input[type=file]：setInputFiles
//   C) 触发器 + filechooser 事件
//   D) 兜底：按 ESC 关任何残留 modal，返回 no-cover 让用户后续手动传
async function setCover(page, selector, filePath, opts = {}) {
  if (!filePath || !require('fs').existsSync(filePath)) return 'no-file';

  // A) 封面添加按钮分支：.article-cover-add
  const ttAdd = page.locator('.article-cover-add').first();
  if (await ttAdd.count() > 0) {
    try {
      // 先点 .article-cover-add 触发弹窗
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null),
        ttAdd.click({ force: true }).catch(() => null)
      ]);
      if (chooser) {
        await chooser.setFiles(filePath).catch(() => {});
        await sleep(5000);
        await closeToutiaoCoverModal(page);
        return 'tt-cover-add-chooser';
      }
      // 没触发 filechooser — 弹窗出来了，找「本地上传」按钮再点
      await sleep(2500);
      const localUp = page.locator('button:has-text("本地上传"), button:has-text("上传封面"), [class*=UploadBtn], [class*=uploadBtn]').first();
      if (await localUp.count() > 0) {
        const [chooser2] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null),
          localUp.click({ force: true }).catch(() => null)
        ]);
        if (chooser2) {
          await chooser2.setFiles(filePath).catch(() => {});
          await sleep(5000);
          await closeToutiaoCoverModal(page);
          return 'tt-cover-local-chooser';
        }
      }
    } catch (e) {}
    // 兜底：覆盖头条的 ESC 关弹窗（封面上传弹窗）
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(1500);
    await closeToutiaoCoverModal(page);
    return 'tt-cover-fallback';
  }

  // B) 直接 file input
  const fileInput = page.locator(selector).first();
  if (await fileInput.count() > 0) {
    await fileInput.setInputFiles(filePath).catch(() => {});
    await sleep(3000);
    return 'uploaded';
  }

  // C) 触发器 + filechooser
  const trigger = opts.triggerSelector
    ? page.locator(opts.triggerSelector).first()
    : page.locator('[class*=cover],[class*=Cover],[class*=upload],[class*=Upload],[class*=image]').filter({ has: page.locator('img,svg,button') }).first();
  if (await trigger.count() > 0) {
    try {
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 5000 }),
        trigger.click({ timeout: 5000, force: true }).catch(() => null)
      ]);
      await chooser.setFiles(filePath);
      await sleep(3000);
      return 'uploaded-via-chooser';
    } catch (e) {}
  }

  // D) 兜底：ESC 关弹窗，不报错，让脚本继续（封面非必需）
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(1500);
  return 'no-trigger-escaped';
}

// ============ v3 新增：粘贴图片到富文本编辑器（2026-08-20 v22.3 用户方案） ============
// 原理：页面内 base64 → Blob → navigator.clipboard.write（ClipboardItem）→ 真实 keyboard Ctrl+V
// 相比 dispatchEvent 构造 ClipboardEvent，navigator.clipboard.write 是浏览器原生写剪贴板，
// Ctrl+V 时编辑器收到的是「真实 paste 事件」，能稳定触发上传（CKEditor/UEditor/ProseMirror/Draft.js 都监听 paste）。
// 优势：绕过 filechooser 弹窗 + 避免 CSDN 自定义图片管理弹窗 + 通用性强。
//
// opts: {
//   frameSelector: 编辑器所在 iframe selector（CSDN 用 #cke_editor iframe，公众号等单页用 null）
//   bodySelector:  iframe 内可编辑 body selector（默认 body.cke_editable；其他平台 body[contenteditable="true"]）
//   insertPosition: 'end'（默认末尾）|'cursor'（光标位置）
//   waitMs: 粘贴后等多久（默认 8s，包含上传 + 插入）
//   label: 日志标签
// }
async function pasteBodyImage(page, imgPath, log, opts = {}) {
  if (!fs.existsSync(imgPath)) return 'no-file';
  const b64 = fs.readFileSync(imgPath).toString('base64');
  const name = imgPath.split(/[\\/]/).pop();
  const type = /\.(png)$/i.test(name) ? 'image/png' : (/\.(gif)$/i.test(name) ? 'image/gif' : 'image/jpeg');
  const frameSel = opts.frameSelector || null;
  const bodySel = opts.bodySelector || 'body.cke_editable, body[contenteditable="true"], body';
  const waitMs = opts.waitMs || 8000;
  const label = opts.label || '粘贴配图';
  // 1) 聚焦编辑器末尾
  let bodyL;
  if (frameSel) {
    const frame = page.frameLocator(frameSel).first();
    bodyL = frame.locator(bodySel).first();
    for (let i = 0; i < 20; i++) {
      if (await bodyL.count().catch(() => 0) > 0) break;
      await sleep(1000);
    }
    if (await bodyL.count().catch(() => 0) === 0) return 'no-cke-frame';
    await bodyL.click({ force: true }).catch(() => {});
  } else {
    bodyL = page.locator(bodySel).first();
    for (let i = 0; i < 20; i++) {
      if (await bodyL.count().catch(() => 0) > 0) break;
      await sleep(1000);
    }
    if (await bodyL.count().catch(() => 0) === 0) return 'no-body';
    await bodyL.click({ force: true }).catch(() => {});
  }
  await page.keyboard.press('Control+End').catch(() => {});
  await sleep(800);
  // 2) 写剪贴板（主文档 evaluate，navigator.clipboard 必须在主文档调用）
  const writeRes = await page.evaluate(({ b64, name, type }) => {
    return (async () => {
      try {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type });
        const item = new ClipboardItem({ [type]: blob });
        await navigator.clipboard.write([item]);
        return 'clipboard-written';
      } catch (e) {
        return 'clipboard-err:' + e.message.slice(0, 60);
      }
    })();
  }, { b64, name, type }).catch(e => 'evaluate-err:' + e.message.slice(0, 60));
  log('  ' + label + ' 剪贴板:', writeRes);
  if (writeRes !== 'clipboard-written') return writeRes;
  await sleep(1500);
  // 3) 真实 Ctrl+V（必须聚焦在编辑器后再触发）
  if (frameSel) {
    // iframe 内编辑器需重新聚焦（navigator.clipboard 切走了主文档焦点）
    const frame = page.frameLocator(frameSel).first();
    await frame.locator(bodySel).first().click({ force: true }).catch(() => {});
  } else {
    await page.locator(bodySel).first().click({ force: true }).catch(() => {});
  }
  await page.keyboard.press('Control+V').catch(() => {});
  await sleep(waitMs);
  // 4) 检查是否插入成功
  const checkFn = async () => {
    if (frameSel) {
      const frame = page.frameLocator(frameSel).first();
      return await frame.locator(bodySel).first().evaluate(b => {
        return b && b.querySelectorAll('img').length > 0;
      }).catch(() => false);
    } else {
      return await page.locator(bodySel).first().evaluate(b => {
        return b && b.querySelectorAll('img').length > 0;
      }).catch(() => false);
    }
  };
  const hasImg = await checkFn();
  return hasImg ? 'inserted(' + writeRes + ')' : 'no-img-visible(' + writeRes + ')';
}

// ============ v2 新增：正文配图 / 统一成功判定 / 弹窗清理 / iframe 注入 ============

const fs = require('fs');

// ============ v3 新增：从正文已上传图片选择封面（2026-08-20 用户约定） ============
// 用户要求：编写图文时先插入正文配图，封面直接「从正文选择」——避免重复上传 + 视觉统一。
// 本函数在各平台封面弹窗内寻找「从正文选择/从文中选择/使用正文图片」等入口，
// 点开后选中正文第一张图（或任意一张正文图）作为封面。找不到入口返回 'no-body-option'，
// 由适配器回退到传统 setCover(filePath) 上传。
//
// opts: {
//   bodyOptionSel:  自定义「从正文选择」入口 selector（默认多平台通用列表）
//   bodyItemSel:    正文图片列表项 selector（默认通用列表）
//   confirmSel:     确认按钮 selector
//   pickIndex:      选中第几张正文图（默认 0 = 第一张）
//   label:          日志标签
//   frame:          FrameLocator（iframe 内封面弹窗时用）
// }
async function setCoverFromBody(page, log, opts = {}) {
  const label = opts.label || '封面';
  const ctx = opts.frame || page;
  const bodyOptionSel = opts.bodyOptionSel || [
    'button:has-text("从正文选择")',
    'button:has-text("从文中选择")',
    'button:has-text("使用正文图片")',
    'button:has-text("从文章中选择")',
    '[class*="from-body"]',
    '[class*="fromBody"]',
    'text="从正文选择"'
  ];
  const bodyItemSel = opts.bodyItemSel || [
    '[class*="body-image"] img',
    '[class*="bodyImage"] img',
    '[class*="from-body"] img',
    '[class*="material"] img',
    '[class*="image-list"] img',
    '[class*="img-list"] img',
    '[class*="gallery"] img',
    '[class*="picture"] img'
  ];
  const confirmSel = opts.confirmSel || [
    'button:has-text("确定")',
    'button:has-text("确认")',
    'button:has-text("使用")',
    'button:has-text("完成")'
  ];
  try {
    // 1) 找「从正文选择」入口
    let entry = null;
    for (const sel of bodyOptionSel) {
      const l = ctx.locator(sel).first();
      if (await l.count().catch(() => 0) > 0) { entry = l; break; }
    }
    if (!entry) { return 'no-body-option'; }
    await entry.scrollIntoViewIfNeeded().catch(() => {});
    await entry.click({ timeout: 5000, force: true }).catch(() => {});
    await sleep(2500);
    // 2) 等正文图列表出现，选中第 pickIndex 张
    const pickIndex = opts.pickIndex || 0;
    for (let attempt = 0; attempt < 6; attempt++) {
      let item = null;
      for (const sel of bodyItemSel) {
        const l = ctx.locator(sel).nth(pickIndex);
        if (await l.count().catch(() => 0) > 0) { item = l; break; }
      }
      if (item) {
        await item.click({ timeout: 4000, force: true }).catch(() => {});
        await sleep(1000);
        // 3) 点确认
        for (const sel of confirmSel) {
          const b = ctx.locator(sel).first();
          if (await b.count().catch(() => 0) > 0) {
            await b.click({ timeout: 4000, force: true }).catch(() => {});
            break;
          }
        }
        await sleep(2000);
        log(`  ${label}: 已从正文选择第 ${pickIndex + 1} 张图作为封面`);
        return 'from-body';
      }
      await sleep(1000);
    }
    return 'no-body-item';
  } catch (e) {
    return 'err:' + e.message.slice(0, 60);
  }
}

// 正文配图插入：best-effort，失败不阻塞主流程
// 路径 A：直接可见的 input[type=file]（部分平台正文图片上传就是 file input）
// 路径 B：工具栏「图片」按钮 + filechooser（page.waitForEvent 能捕获 iframe 内的 filechooser）
// 路径 C：兜底 ESC，返回 no-trigger
// opts: { toolbarSelector, frame: FrameLocator, label }
async function insertBodyImage(page, filePath, opts = {}) {
  if (!filePath || !fs.existsSync(filePath)) return 'no-file';
  const ctx = opts.frame || page;
  const label = opts.label || '正文配图';
  const log = (opts && opts.log) || (() => {});   // 2026-08-20 修复：log 未定义导致 closeModals 抛错
  try {
    // A) 直接 file input（可见的优先）
    const fileInputs = page.locator('input[type=file]');
    const cnt = await fileInputs.count().catch(() => 0);
    for (let i = 0; i < cnt; i++) {
      const fi = fileInputs.nth(i);
      if (await fi.isVisible().catch(() => false)) {
        await fi.setInputFiles(filePath).catch(() => {});
        await sleep(3000);
        await closeModals(page, log, { label });
        return 'direct-input';
      }
    }
    // B) 工具栏图片按钮 + filechooser
    const btnSel = opts.toolbarSelector ||
      'button[class*=image]:has-text("图片"), [class*=toolbar] button[class*=image], [class*=toolbar] [class*=imageBtn], [title*="图片"], [aria-label*="图片"], [class*=insert-image], [class*=img-btn]';
    const btn = ctx.locator(btnSel).first();
    if (await btn.count() > 0) {
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null),
        btn.click({ force: true }).catch(() => null)
      ]);
      if (chooser) {
        await chooser.setFiles(filePath).catch(() => {});
        await sleep(4000);
        await closeModals(page, log, { label });
        return 'toolbar-chooser';
      }
    }
    // C) 兜底
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(1200);
    return 'no-trigger';
  } catch (e) {
    return 'err:' + e.message.slice(0, 60);
  }
}

// 统一成功判定：轮询 URL 正则 / 正文关键词 / toast 文案
// spec: { urlRe, words: [], toastSel, maxWaitMs, intervalMs, failWords }
async function waitForResult(page, log, spec = {}) {
  const urlRe = spec.urlRe || null;
  const words = spec.words || [];
  const toastSel = spec.toastSel || '[class*=toast], [class*=Toast], [class*=message], [class*=Message], [class*=success]';
  const failWords = spec.failWords || ['失败', '错误', '请稍后'];
  const maxWaitMs = spec.maxWaitMs || 60000;
  const intervalMs = spec.intervalMs || 2000;
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    await sleep(intervalMs);
    const s = await page.evaluate(({ words, toastSel, failWords, urlReSrc }) => {
      const t = (document.body.innerText || '').slice(0, 8000);
      const url = location.href;
      const toastEl = document.querySelector(toastSel);
      const toastText = toastEl && toastEl.offsetParent !== null ? (toastEl.innerText || '').trim() : '';
      const hitWord = words.find(w => t.includes(w)) || '';
      const hitFail = failWords.find(w => t.includes(w)) || '';
      const urlHit = urlReSrc ? new RegExp(urlReSrc, 'i').test(url) : false;
      return { url, toastText, hitWord, hitFail, urlHit };
    }, { words, toastSel, failWords, urlReSrc: urlRe ? urlRe.source : null }).catch(() => ({ url: '', toastText: '', hitWord: '', hitFail: '', urlHit: false }));
    if (s.toastText) log('  toast:', s.toastText.slice(0, 80));
    // 明确失败 toast 立即返回失败
    if (s.hitFail && /失败|错误/.test(s.toastText)) return { ok: false, url: s.url, reason: 'fail-toast:' + s.toastText.slice(0, 60), toast: s.toastText };
    const ok = s.urlHit || (!!s.hitWord && !s.hitFail) || /成功|已保存|已发布|已存入|草稿|审核中|提交成功/.test(s.toastText);
    if (ok) return { ok: true, url: s.url, reason: s.hitWord || s.toastText || 'url-match', toast: s.toastText };
  }
  return { ok: false, url: '', reason: 'timeout', toast: '' };
}

// 弹窗清理：确定/取消/ESC/X 多级兜底（由 closeToutiaoCoverModal 泛化）
// opts: { modalSel, label }
async function closeModals(page, log, opts = {}) {
  const modalSel = opts.modalSel || '[class*=byte-modal], [class*=modal], [class*=dialog], [class*=Modal], [class*=Dialog], [class*=popup], [class*=Popup]';
  for (let i = 0; i < 3; i++) {
    let anyOpen = false;
    try {
      const mods = await page.locator(modalSel).all();
      for (const m of mods) {
        if (await m.count() === 0) continue;
        if (!await m.isVisible().catch(() => false)) continue;
        anyOpen = true;
        const xBtn = m.locator('button[class*=close], [aria-label*=关闭], [class*=close-btn], [class*=Close]').first();
        if (await xBtn.count() > 0) await xBtn.click({ force: true }).catch(() => {});
        const cancelBtn = m.locator('button:has-text("取消")').first();
        if (await cancelBtn.count() > 0) await cancelBtn.click({ force: true }).catch(() => {});
        const confirmBtn = m.locator('button:has-text("确定"), button:has-text("确认")').first();
        if (await confirmBtn.count() > 0 && await confirmBtn.isVisible().catch(() => false)) await confirmBtn.click({ force: true }).catch(() => {});
      }
    } catch (e) {}
    if (!anyOpen) {
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(400);
      break;
    }
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(800);
  }
}

// iframe 内正文 HTML 注入（公众号用）：frame 为 FrameLocator
async function setRichBodyInFrame(frame, selector, html) {
  const ce = frame.locator(selector).first();
  if (await ce.count() === 0) return 'no-editor';
  await ce.click().catch(() => {});
  await sleep(1200);
  const r1 = await frame.evaluate(({ sel, h }) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.focus();
    el.innerHTML = h;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return (el.innerText || '').length > 50;
  }, { sel: selector, h: html }).catch(() => false);
  if (r1) return 'innerHTML-in-frame';
  const r2 = await frame.evaluate(({ sel, h }) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('insertHTML', false, h);
    return (el.innerText || '').length > 50;
  }, { sel: selector, h: html }).catch(() => false);
  return r2 ? 'insertHTML-in-frame' : 'failed';
}

// ============ v4 新增：正文配图统一处理（0902） ============
// 背景：0902 实测各平台适配器在正文无 <!--IMGN--> 占位符时把图片全部追加文末（头条甚至传了不插）。
// 本函数统一两种行为：
//   1) 正文有占位符 → 按序号替换 IMGn（缺图的占位符清掉），与各适配器原逻辑一致
//   2) 无占位符 → 按段落均分位置穿插（HTML 按 </p> 分段，markdown 按 \n\n 分段），
//      约 1/3、2/3 处落图；无法分段（≤1 段）时退回文末追加旧行为
// imgTags：与图片序号对齐的成品片段数组（HTML 适配器传 '<p><img…></p>'，CSDN 传 '![](url)'，允许稀疏）
function interleaveImages(content, imgTags) {
  const all = Array.isArray(imgTags) ? imgTags : [];
  if (!all.length || !content) return content;
  if (/<!--\s*IMG\d+\s*-->/.test(content)) {
    // 占位符模式：按序号替换（缺图的占位符清掉）。优先整段替换（占位符独占一个 <p> 时连同外壳一起换，避免 <p> 嵌套）
    const used = new Set();
    let out = content.replace(/<p>\s*<!--\s*IMG(\d+)\s*-->\s*<\/p>/gi, (m, n) => {
      const t = all[Number(n)];
      if (t) used.add(Number(n));
      return t || '';
    });
    out = out.replace(/<!--\s*IMG(\d+)\s*-->/g, (m, n) => {
      const t = all[Number(n)];
      if (t) used.add(Number(n));
      return t || '';
    });
    // 混合场景兜底：上传成功但正文没写对应占位符的图，穿插进正文（原逻辑是追加文末）
    const rest = all.map((t, i) => (t && !used.has(i)) ? t : null);
    if (rest.some(Boolean)) out = interleaveImages(out, rest);
    return out;
  }
  const imgs = all.filter(Boolean);
  if (!imgs.length) return content;
  const isHtml = /<\/p>/i.test(content);
  let blocks;
  if (isHtml) {
    const parts = content.split(/(<\/p>)/i);
    blocks = [];
    for (let i = 0; i < parts.length; i += 2) {
      const seg = (parts[i] || '') + (parts[i + 1] || '');
      if (seg.trim()) blocks.push(seg);
    }
  } else {
    blocks = content.split(/\n{2,}/).filter(b => b.trim());
  }
  if (blocks.length < 2) {
    return isHtml ? content + imgs.join('') : content + '\n\n' + imgs.join('\n\n');
  }
  const m = blocks.length;
  // 第 i 张图插在约 (i+1)*m/(n+1) 段之后；位置重复/越界时顺延，保证不挤同一段
  const after = [];
  let last = 0;
  for (let i = 0; i < imgs.length; i++) {
    let p = Math.round((i + 1) * m / (imgs.length + 1));
    if (p <= last) p = last + 1;
    if (p > m) p = m;
    after.push(p);
    last = p;
  }
  let out = '';
  for (let i = 0; i < m; i++) {
    out += blocks[i];
    for (let j = 0; j < imgs.length; j++) {
      if (after[j] === i + 1) out += isHtml ? imgs[j] : ('\n\n' + imgs[j]);
    }
    if (!isHtml && i < m - 1) out += '\n\n';
  }
  return out;
}

// markdownToBlocksHtml —— md→HTML（按空行分块，块级元素永不进 <p>）
// 0910 自 bilibili.v4.js 下沉为共享转换器：B站专栏正文唯一转换源；知乎在 item.html 缺失时兜底。
// 设计要点：标题/图片占位/代码围栏/列表各自独立成块，段落块内单换行转 <br>，块间零裸换行
// （B站编辑器会把标签间换行渲染成 <br> 产生段间空行——0910 B站排版事故定论，见 AGENTS.md）。
function markdownToBlocksHtml(md) {
  const inline = (s) => String(s)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\*(.+?)\*/g, '<i>$1</i>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  // 0911 修：代码围栏先整体抽出为占位符——围栏内的空行不能参与下面的「按空行分块」，
  // 否则含空行的代码块会被从中间切断（前半 <pre>、后半掉成 <p> 且缩进被 HTML 折叠、裸围栏外泄，
  // CSDN/B站/知乎均因此出现「代码块排版全乱」）。抽出时内容做 HTML 转义。
  const fences = [];
  let src = String(md || '').replace(/\r\n/g, '\n');
  src = src.replace(/```([a-zA-Z0-9]*)\n[\s\S]*?(?:\n```|$)/g, (m, lang) => {
    const code = m.replace(/^```[a-zA-Z0-9]*\n?/, '').replace(/\n?```\s*$/, '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // 0912 定论：CSDN 文章页的高亮与「复制」代码卡片挂在 code 的 language-* 类上（编辑器原生
    // 产物即 <pre><code class="language-x">）；裸 <pre> 渲染成无高亮纯色块（0912 用户实测"代码块看着怪"）
    fences.push('<pre><code' + (lang ? ' class="language-' + lang.toLowerCase() + '"' : '') + '>' + code + '</code></pre>');
    return '\n\n@@FENCE' + (fences.length - 1) + '@@\n\n';
  });
  const blocks = src.replace(/^[ \t]*\n+|\n+[ \t]*$/g, '').split(/\n{2,}/);
  const out = [];
  for (const raw of blocks) {
    const b = raw.trim();
    if (!b) continue;
    const fenceHit = b.match(/^@@FENCE(\d+)@@$/);
    if (fenceHit) { out.push(fences[Number(fenceHit[1])]); continue; }
    const h = b.match(/^(#{1,3})\s+(.+)$/);
    if (h) { out.push('<h' + h[1].length + '>' + inline(h[2]) + '</h' + h[1].length + '>'); continue; }
    if (/^<!--IMG\d+-->$/.test(b)) { out.push(b); continue; } // 占位符独立成块,发布阶段原位替换为 figure
    const img = b.match(/^!\[[^\]]*\]\(([^)]+)\)$/);
    if (img) { out.push('<figure class="img-box" contenteditable="false"><img src="' + img[1] + '"></figure>'); continue; }
    const lines = b.split('\n');
    if (lines.every(l => /^[-*]\s+/.test(l.trim()))) { // 列表块(整块都是列表项)
      out.push(lines.map(l => '<p>· ' + inline(l.trim().replace(/^[-*]\s+/, '')) + '</p>').join(''));
      continue;
    }
    out.push('<p>' + inline(b).replace(/\n/g, '<br>') + '</p>');
  }
  return out.join('');
}

// ===== 图片体积预压缩（0912 自 csdn.v4.js 下沉为共享工具）=====
// 为什么要有共享版：各平台图床/接口都有体积上限，且企业配图池体积跨度极大（实测 0.06MB–10.6MB）。
// 原先只有 CSDN 适配器里有压缩，其余平台原图直传（大图可能被拒，或把 base64 撑到十几 MB）。
// 按 0908 元规则「能判定的规则要落到可复用代码」，故下沉：各平台只传自己的阈值——
//   CSDN 4.5MB（图床 OBS 硬限 5MB，实测 4.90MB 过 / 5.00MB 挂）
//   一点号 4.5MB（保守值，真实上限未实测）
//   B站专栏 2MB（写法规范里写死的配图上限 ≤2M）
// 行为（0920 起）：一律转交 scripts/shrink_image.py —— 先 EXIF 摆正、长边收到 1920、q88，
//   仍超本平台阈值再按 --max-bytes 逐级降档；产物落 <publish-pipeline>/out/shrink/。
//   ⚠ 压缩规则只在那一个文件里，别再在这里加第二套（历史上两处各压各的，同图两种结果）。
// python 子进程锁 UTF-8：管道下 Python 退回 ANSI 代码页（本机 cp936），脚本一打印 ✅/⚠ 就 UnicodeEncodeError
const PY_UTF8_ENV = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
let _shrinkPyCache;
function findPythonBin() {
  if (_shrinkPyCache !== undefined) return _shrinkPyCache;
  const { execFileSync } = require('child_process');
  const pathx = require('path');   // ⚠ 本文件顶部没有引 path（0912 实测踩坑：漏引导致 shrinkImageIfNeeded 直接 ReferenceError）
  const cands = [
    pathx.join(__dirname, '..', '..', 'runtime', 'python', 'python.exe'),   // 工作空间内置便携 Python 优先
    'C:/Users/user/AppData/Local/Programs/Python/Python312/python.exe',
    'C:/Users/user/AppData/Local/Programs/Python/Python313/python.exe',
    'python', 'py'
  ];
  _shrinkPyCache = null;
  for (const pyCand of cands) {
    try { execFileSync(pyCand, ['-c', 'import PIL;print(PIL.__version__)'], { stdio: 'pipe', timeout: 15000, env: PY_UTF8_ENV }); _shrinkPyCache = pyCand; break; } catch (_) {}
  }
  return _shrinkPyCache;
}

// 超过 maxBytes 的图自动压成 JPEG；返回 { path, ext, note, shrunk }
// 压缩不可用时原样返回并带 note（调用方可提示，但不应因此中断发布）
function shrinkImageIfNeeded(imgPath, opts = {}) {
  const fsx = require('fs');
  const pathx = require('path');
  const maxBytes = Number(opts.maxBytes) || 4718592;
  const ext0 = (pathx.extname(imgPath).slice(1).toLowerCase() || 'jpg').replace(/[^a-z]/g, '') || 'jpg';
  let size;
  try { size = fsx.statSync(imgPath).size; } catch (e) { return { path: imgPath, ext: ext0, note: null, shrunk: false }; }
  if (size <= maxBytes) return { path: imgPath, ext: ext0, note: null, shrunk: false };
  const py = findPythonBin();
  if (!py) return { path: imgPath, ext: ext0, note: `原图 ${(size / 1048576).toFixed(2)}MB 超 ${(maxBytes / 1048576).toFixed(1)}MB 上限，且未找到带 PIL 的 Python，无法自动压缩`, shrunk: false };
  const { execFileSync } = require('child_process');
  const outDir = opts.outDir || pathx.join(__dirname, '..', 'out', 'shrink');
  fsx.mkdirSync(outDir, { recursive: true });
  // 0920 统一：压缩规则只有 scripts/shrink_image.py 一处（EXIF 摆正 → 长边 ≤1920 → q88，再按 --max-bytes 降档）。
  //   这里原先自带一份**内联 Python**：只按体积试缩放×质量、既无长边上限也不摆 EXIF —— 同一张 4000×3000 的图
  //   从 9876 传会缩到 1920，从 CLI 走仍是 4000 px，两套都自称"自动压缩"。产物路径由脚本打在 stdout 最后一行。
  const script = pathx.join(__dirname, '..', 'scripts', 'shrink_image.py');
  try {
    const stdout = execFileSync(py, [script, imgPath, outDir, '--max-bytes', String(maxBytes)],
      { encoding: 'utf8', timeout: 120000, env: PY_UTF8_ENV });
    const dst = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).pop();
    if (!dst || !fsx.existsSync(dst)) {
      return { path: imgPath, ext: ext0, note: `原图 ${(size / 1048576).toFixed(2)}MB 超上限，压缩未产出文件`, shrunk: false };
    }
    const nb = fsx.statSync(dst).size;
    const ext = (pathx.extname(dst).slice(1).toLowerCase() || 'jpg');
    return {
      path: dst, ext, shrunk: true,
      note: `原图 ${(size / 1048576).toFixed(2)}MB 超 ${(maxBytes / 1048576).toFixed(1)}MB 上限 → 压缩为 ${(nb / 1048576).toFixed(2)}MB ${ext.toUpperCase()}`
        + `（长边≤1920·EXIF 摆正·体积兜底）` + (nb > maxBytes ? ' ⚠已压到最小档仍超限，平台可能仍拒收' : '')
    };
  } catch (e) {
    return { path: imgPath, ext: ext0, note: `自动压缩失败: ${e.message.slice(0, 60)}`, shrunk: false };
  }
}

// ===== 公众号通用排版（0914 定稿，全仓唯一标准，见 AGENTS.md「公众号通用排版格式」）=====
// ⚠ 以下三个常量必须与 md2batch.py 的 P_STYLE/H2_STYLE/H3_STYLE 完全一致（Python/JS 双份，
//   改一处必同步另一处；一致性由 scripts/test_wechat_format.js + md2batch 侧比对守住）。
// 用途：不带 item.html、只给 markdown content 的公众号条目，由 weixin.v4 回退调用本函数，
//   使其排版与「经 md2batch 出稿」完全相同。正文两端对齐/无缩进/行高1.85/段距22px；
//   `##`/`###`/独立成行 `**小标题**` → 左竖条块级标题（`##`=大标题档 20px/5px 深蓝条；`###` 与独立加粗=小标题档 16px/3px 浅蓝条，0922 拉开两档）；图片占位符留裸 <p> 交 interleaveImages 居中替换。
const WX_P_STYLE = "margin:0 0 22px;padding:0;font-size:16px;line-height:1.85;color:#3a3a3a;letter-spacing:0.5px;text-align:justify";
const WX_H2_STYLE = "margin:36px 0 16px;padding:0 0 0 14px;font-size:20px;font-weight:bold;line-height:1.5;color:#1a1a1a;border-left:5px solid #2563eb";
const WX_H3_STYLE = "margin:26px 0 12px;padding:0 0 0 10px;font-size:16px;font-weight:bold;line-height:1.5;color:#333;border-left:3px solid #93c5fd";
// 1119：图注行（独立成段、以「示意图：」开头）小字样式，与 md2batch.py 的 CAPTION_STYLE 同步。
const WX_CAPTION_STYLE = "margin:0 0 22px;padding:0;font-size:12px;line-height:1.6;color:#999;text-align:center";
function markdownToWechatHtml(md) {
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");
  const fences = [];
  let src = String(md || "").replace(/\r\n/g, "\n");
  src = src.replace(/```([a-zA-Z0-9]*)\n[\s\S]*?(?:\n```|$)/g, (m, lang) => {
    const code = m.replace(/^```[a-zA-Z0-9]*\n?/, "").replace(/\n?```\s*$/, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    fences.push("<pre><code" + (lang ? ' class="language-' + lang.toLowerCase() + '"' : "") + ">" + code + "</code></pre>");
    return "\n\n@@FENCE" + (fences.length - 1) + "@@\n\n";
  });
  // 引用块（`>` 行）：剥掉引用标记后按普通块处理（0915，与 md2batch.py::md_to_html 同步）。
  // 此前 `>` 无处理 → 整段引用并成一个 <p>、且 `>` 被 esc 成 &gt; 漏进正文（公众号/百家号事故）。
  // 剥标记而非渲染 <blockquote>：`> **关于示例企业B**` 剥完即独立成行加粗，自然落到块级小标题分支；
  // 且背景框类写法在百家号会被平台 CSS/清洗器改写（同「竖条贴字」教训），普通块跨平台最稳。
  // 只在代码围栏已抽出为 @@FENCEn@@ 占位后执行，故不会动代码块内的 `>`。
  src = src.split("\n").map((l) => (/^\s*>/.test(l) ? l.replace(/^\s*>\s?/, "") : l)).join("\n");
  const out = [];
  for (const raw of src.replace(/^[ \t]*\n+|\n+[ \t]*$/g, "").split(/\n{2,}/)) {
    const b = raw.trim();
    if (!b) continue;
    const fh = b.match(/^@@FENCE(\d+)@@$/);
    if (fh) { out.push(fences[Number(fh[1])]); continue; }
    if (/^<!--IMG\d+-->$/.test(b)) { out.push(b); continue; } // 裸占位符，交 interleaveImages 居中替换
    if (b === "---") { out.push("<hr/>"); continue; }
    let m;
    if ((m = b.match(/^###\s+(.+)$/))) { out.push('<p style="' + WX_H3_STYLE + '">' + inline(m[1].replace(/[*。]/g, "")) + "</p>"); continue; }
    if ((m = b.match(/^##\s+(.+)$/))) { out.push('<p style="' + WX_H2_STYLE + '">' + inline(m[1].replace(/[*。]/g, "")) + "</p>"); continue; }
    if ((m = b.match(/^#\s+(.+)$/))) { continue; } // H1=标题，公众号单独字段，正文里跳过
    if (/^示意图[：:]/.test(b)) { out.push('<p style="' + WX_CAPTION_STYLE + '">' + inline(b) + "</p>"); continue; } // 1119 图注纯文本
    if ((m = b.match(/^\*\*(.+?)\*\*$/))) { out.push('<p style="' + WX_H3_STYLE + '">' + inline(m[1].replace(/。$/, "")) + "</p>"); continue; } // 独立成行加粗=小标题档（0922 改判，见 md2batch.py 同分支注释）
    if (b.split("\n").every(l => /^\s*[-*]\s+/.test(l))) { out.push("<ul>" + b.split("\n").map(l => "<li>" + inline(l.replace(/^\s*[-*]\s+/, "")) + "</li>").join("") + "</ul>"); continue; }
    out.push('<p style="' + WX_P_STYLE + '">' + inline(b).replace(/\n/g, "<br>") + "</p>");
  }
  return out.join("\n");
}

// 0918：发布收尾统一口径 —— 关掉实例内**所有工作页**（非 about:blank/file:/chrome:/devtools: 的页面，
// 含适配器/站点自己开的标签页），再确保恰好剩一张空白页保活。
// 为什么必须有：只关 page 一个变量的话，站点自开的标签页会残留成「活页面」，把空闲回收器的
// 判据④（页面上有活内容不关）无限期挡住——0918 示例企业A百家号/头条两实例挂了 5 小时就是这来的。
// 成功/失败/中止路径都必须走到这一步（index.js 的 finally 统一调用）。
// ⚠ 零页会令 Chrome 整体退出（顺企等「页面即会话」的站点会被打断），所以关完必须补保活页。
// ctx 允许为 null/已断开（dry-run 的 browser.close() 之后）——内部全 try/catch，安静返回。
const CLOSE_WORK_BLANK_RE = /^(about:blank|file:|chrome:|devtools:)/i;   // 与 lib/idle-close.js 的 BLANK 口径一致
// opts.passes / opts.settleMs（0918 补）：**多轮收尾**，治「迟开的页面」——有的站点会在我们
//   关完页之后又自己开一张（实测头条后台把 `mp-sw.js` 开成标签页，第一轮收尾时它还没出现），
//   一轮收不干净就还会留下活页面、继续挡住回收器。默认 1 轮（等价于旧行为），需要时传多轮：
//   每轮之间等 settleMs 毫秒，让迟开的页面浮出来再收一遍。
async function closeWorkPages(ctx, log, opts = {}) {
  const passes = Math.max(1, Number(opts.passes) || 1);
  const settleMs = Math.max(0, Number(opts.settleMs) || 1200);
  const out = { closed: 0, kept: 0, created: 0, passes: 0 };
  if (!ctx) return out;
  for (let i = 0; i < passes; i++) {
    out.passes = i + 1;
    let pages = [];
    try { pages = ctx.pages(); } catch (e) { return out; }
    for (const p of pages) {
      let url = "";
      try { url = p.url(); } catch (e) { continue; }        // url 都取不到 = 页已死，跳过
      if (CLOSE_WORK_BLANK_RE.test(url)) continue;          // 空白页留着当保活页
      try { await p.close(); out.closed++; } catch (e) {}   // 关不掉（占用/已关）也不阻塞收尾
    }
    try {
      const left = ctx.pages();
      out.kept = left.length;
      if (left.length === 0) { await ctx.newPage(); out.created++; out.kept = 1; }
    } catch (e) {}
    if (i < passes - 1 && settleMs) await new Promise((r) => setTimeout(r, settleMs));
  }
  if (log) {
    log(`   收尾：关工作页 ${out.closed} 个，保活空白页 ${out.kept} 个`
      + (out.passes > 1 ? `（${out.passes} 轮）` : ''));
  }
  return out;
}

module.exports = { rnd, sleep, humanType, setRichBody, humanDelay, detectBlock, waitWhileBlocked, restoreWindowOnScreen, parkWindowOffScreen, setCover, insertBodyImage, waitForResult, closeModals, setRichBodyInFrame, setCoverFromBody, pasteBodyImage, interleaveImages, markdownToBlocksHtml, markdownToWechatHtml, shrinkImageIfNeeded, closeWorkPages, CLOSE_WORK_BLANK_RE, WX_P_STYLE, WX_H2_STYLE, WX_H3_STYLE, WX_CAPTION_STYLE };
