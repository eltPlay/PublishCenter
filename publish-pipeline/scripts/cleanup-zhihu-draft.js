// 一次性清理脚本：删除知乎自检草稿（用完即删）
const { withBrowserCleanup } = require('../lib/browser-cleanup');
const DRAFT_ID = process.argv[2];
if (!DRAFT_ID) { console.error('用法: node cleanup-zhihu-draft.js <draftId>'); process.exit(1); }
withBrowserCleanup(async (_x, api) => {
  const { chromium } = require('C:/Users/user/.workbuddy/binaries/node/browseruse/node_modules/playwright');
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9233');
  api.adopt(browser, 9233);
  const ctx = browser.contexts()[0];
  const cookies = await ctx.cookies(['https://www.zhihu.com', 'https://zhuanlan.zhihu.com']);
  const cookieStr = cookies.map(c => `${c.name}=${c.value}`).join('; ');
  const headers = {
    'cookie': cookieStr,
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/203.0.113.10 Safari/537.36',
    'x-requested-with': 'fetch'
  };
  const r = await fetch(`https://zhuanlan.zhihu.com/api/articles/${DRAFT_ID}`, { method: 'DELETE', headers });
  console.log(`DELETE -> ${r.status}`, r.ok ? '✅ 草稿已删除' : (await r.text().catch(()=>'')).slice(0,120));
  browser.close().catch(() => {});
  process.exit(0);
}, { port: 9233 }).catch(e => { console.error('FATAL', e.message); process.exit(1); });
