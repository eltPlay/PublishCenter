#!/usr/bin/env node
// scripts/zhihu-find-question.js —— 知乎「真实问题」检索（1125 增，配合回答通道启用）
//
// 为什么要单独一条：知乎回答必须挂在一个**真实存在的问题**下（不自问自答）。
//   每日 1 篇回答的选题来自监测问题池，但池里是关键词不是问题 id——本脚本把关键词
//   换成候选问题（qid/标题/回答数/关注数/创建时间），创作班据此挑一个再写回答。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\zhihu-find-question.js <企业> --query "<关键词>" [--limit 8] [--json]
//   … --selftest        纯函数自测（不碰浏览器）
//
// 说明：走登录态实例的搜索页（游客搜索会被反爬挡），不 adopt、不写任何状态；
//   跑完关闭自己开的页面；实例是本脚本拉起时一并回收（与 zhihu-answer.js 一致）。
const path = require('path');
const fs = require('fs');
const { chromium } = require('../lib/wsroot').requirePlaywright();
const ports = require('../auth-manager/ports');
const store = require('../auth-manager/store');
const driver = require('../lib/driver');
driver.enableExitCleanup();   // 1208：连接失败/异常退出也要关掉本进程自己拉起的实例

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 搜索结果里拿问题 id（/question/<id>） */
function qidOf(href) {
  const m = String(href || '').match(/question\/(\d+)/);
  return m ? m[1] : '';
}

/** 纯函数：搜索结果锚点 → 去重候选（不访问网络，selftest 可测） */
function parseAnchors(raw) {
  const out = [];
  const seen = new Set();
  for (const it of raw || []) {
    const qid = qidOf(it && it.href);
    const title = String((it && it.text) || '').replace(/\s+/g, ' ').trim();
    if (!qid || seen.has(qid)) continue;
    if (title.length < 8) continue;                                  // 「查看全部 12 个回答」这类按钮
    if (/^(查看全部|关注问题|写回答|邀请回答)/.test(title)) continue;
    seen.add(qid);
    out.push({ qid, title });
  }
  return out;
}

async function connectOrLaunch(ent) {
  const port = ports.portFor(ent, 'zhihu');
  try { return { browser: await chromium.connectOverCDP('http://127.0.0.1:' + port), port, launched: false }; }
  catch (e1) {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
    const pf = (cfg.platforms && cfg.platforms.zhihu) || {};
    const pcfg = Object.assign({ name: 'zhihu' }, pf, {
      chromePath: cfg.chromePath, browser: pf.browser || cfg.browser,
      enterprise: ent, profileDir: store.profileDir(ent, 'zhihu'), port,
    });
    driver.ensureChrome(pcfg, { headless: pf.headless !== undefined ? !!pf.headless : !!(cfg.headless), startMinimized: true });
    for (let i = 0; i < 20; i++) { if (driver.probe(port)) break; await sleep(1500); }
    return { browser: await chromium.connectOverCDP('http://127.0.0.1:' + port), port, launched: true };
  }
}

async function search(ent, query, limit) {
  const { browser } = await connectOrLaunch(ent);
  const port = ports.portFor(ent, 'zhihu');
  const { withBrowserCleanup } = require('../lib/browser-cleanup');
  return withBrowserCleanup(async (ctx) => {
    let page = null;
    try {
      const c = ctx || browser.contexts()[0] || (await browser.newContext());
      page = await c.newPage();
      const url = 'https://www.zhihu.com/search?type=content&q=' + encodeURIComponent(query);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await sleep(5000);
      const raw = await page.evaluate(() => Array.from(document.querySelectorAll('a[href*="/question/"]'))
        .map((a) => ({ href: a.href, text: (a.innerText || '').trim() })));
      let items = parseAnchors(raw).slice(0, Math.max(1, Math.min(20, limit)));
      // 尽量补回答数/关注数/创建时间（API 不可用就留空，不影响候选）
      const ids = items.map((x) => x.qid);
      const detail = await page.evaluate(async (qids) => {
        const out = {};
        for (const q of qids) {
          try {
            const r = await fetch('https://www.zhihu.com/api/v4/questions/' + q + '?include=answer_count,follower_count,visits_count,created',
              { headers: { 'x-requested-with': 'fetch' } });
            if (!r.ok) continue;
            const j = await r.json();
            out[q] = {
              answer_count: j.answer_count, follower_count: j.follower_count,
              visits_count: j.visits_count, created: j.created,
            };
          } catch (e) { /* 单条失败不影响候选 */ }
        }
        return out;
      }, ids).catch(() => ({}));
      items = items.map((x) => Object.assign(x, detail[x.qid] || {}));
      return { query, url, port, items };
    } finally {
      try { if (page) await page.close(); } catch (e) {}
    }
  }, { browser, port, recycle: true });
}

function selftest() {
  let fail = 0, n = 0;
  const ok = (name, got, want) => {
    n++;
    if (JSON.stringify(got) === JSON.stringify(want)) return;
    fail++;
    console.log('  ✗ ' + name + ' 期望 ' + JSON.stringify(want) + ' 实得 ' + JSON.stringify(got));
  };
  ok('qid 解析', qidOf('https://www.zhihu.com/question/562671662'), '562671662');
  ok('qid 非问题链接', qidOf('https://www.zhihu.com/people/x'), '');
  ok('候选取舍：去重/短标题/按钮',
    parseAnchors([
      { href: 'https://www.zhihu.com/question/111', text: '无尘车间地面都是怎么造出来的？' },
      { href: 'https://www.zhihu.com/question/111', text: '重复的问题标题也要去掉' },
      { href: 'https://www.zhihu.com/question/222', text: '查看全部 12 个回答' },
      { href: 'https://www.zhihu.com/question/333', text: '短' },
      { href: 'https://www.zhihu.com/question/444', text: '洁净室的风量到底该怎么配才不浪费？' },
    ]),
    [
      { qid: '111', title: '无尘车间地面都是怎么造出来的？' },
      { qid: '444', title: '洁净室的风量到底该怎么配才不浪费？' },
    ]);
  console.log(fail ? 'FAIL ' + fail + '/' + n : 'PASS ' + n + '/' + n);
  process.exit(fail ? 1 : 0);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) return selftest();
  const opt = (name, d) => {
    const i = argv.indexOf('--' + name);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
  };
  const ent = argv.filter((a) => !a.startsWith('--'))[0];
  const query = opt('query', '');
  const limit = Number(opt('limit', '8')) || 8;
  if (!ent || !query) {
    console.error('用法：node publish-pipeline\\scripts\\zhihu-find-question.js <企业> --query "<关键词>" [--limit 8] [--json]');
    process.exit(2);
  }
  const watchdog = setTimeout(() => { console.error('WATCHDOG: 180s 未完成，强制退出'); process.exit(3); }, 180000);
  const r = await search(ent, query, limit);
  clearTimeout(watchdog);
  if (argv.includes('--json')) process.stdout.write(JSON.stringify(r) + '\n');
  else {
    console.log('搜索「' + query + '」→ ' + r.items.length + ' 个候选问题（' + r.url + '）');
    for (const x of r.items) {
      const meta = [
        x.answer_count !== undefined ? '回答 ' + x.answer_count : '',
        x.follower_count !== undefined ? '关注 ' + x.follower_count : '',
      ].filter(Boolean).join(' / ');
      console.log('  ' + x.qid + '\t' + x.title + (meta ? '  [' + meta + ']' : ''));
    }
  }
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(String((e && e.message) || e).split('\n')[0]); process.exit(3); });
module.exports = { qidOf, parseAnchors, selftest };