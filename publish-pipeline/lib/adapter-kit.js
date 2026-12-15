// lib/adapter-kit.js —— v4 适配器同构工具的唯一正本（0917 从 12 个适配器里收编）
//
// 为什么收编：0916 体检时 stripMarkdown 在 3 个适配器里逐字重复、firstVisible 4 处、
// getCookies 6 处、sleep 8 处（lib/helpers 明明导出了）——同一逻辑多份拷贝必然漂移
// （改一处忘三处）。收编原则=**纯搬移不改逻辑**：这里每个函数的函数体与原适配器里的
// 拷贝逐字一致（getCookies 按域名参数化、firstVisibleInFrame 与 firstVisible 是同一实现
// 的两个入参形态）；凡各平台行为有差异的变体（weibo 的 toPlainText、netease/xiaohongshu
// 的 stripHtml）**不在收编范围**，仍留在各适配器里。
//
// ⚠ 本机没有能端到端跑适配器的测试（只有 node --check + registry 冒烟），所以收编时
//   唯一允许的改动是「删本地定义、改为 require」——任何想顺带改行为的冲动都留到有测试再做。
const path = require('path');
const { sleep } = require('./helpers');

// md → 纯文本（剥 IMG 占位/代码围栏/链接/标签/标题号/加粗/行内码/实体，收尾空白整理）。
// 原样收编自 channels/douyin/kuaishou 三处逐字相同的实现。
function stripMarkdown(s) {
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
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 轮询等第一组命中的「可见」元素（500ms 步进）。root 传 page 即 firstVisible、传 frame 即
// firstVisibleInFrame——channels 的 wujie iframe 版与另外三家的 page 版是同一实现。
async function firstVisible(root, selectors, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      const loc = root.locator(sel).filter({ visible: true }).first();
      if (await loc.count().catch(() => 0)) return loc;
    }
    await sleep(500);
  }
  return null;
}

// 读当前页面上下文在指定域的 Cookie，拼成请求头用的 name=value; … 串。
// 原各适配器各自硬编码自己的域名；收编后域名由调用方传入（各家的 HDRS/常量不动）。
async function getCookies(page, domain) {
  const cookies = await page.context().cookies('https://' + domain);
  return cookies.map(c => c.name + '=' + c.value).join('; ');
}

module.exports = { sleep, stripMarkdown, firstVisible, getCookies };
