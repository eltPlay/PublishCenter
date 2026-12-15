#!/usr/bin/env node
// test-official-site-publish.js —— 官网「建稿 ≠ 上线」的夹具（1102 B3）。
//
// 真实事故：`saveArticle` 成功就写 status:'done'，`publishSite()` 的 done=false 只进报告，
// 退出码仍 0；重跑时全部跳过 ⇒ 建了稿没上线，账本全绿。另一头 publishSite 抛错时
// 报告根本不落盘，已建 10 篇连 NewsId 都查不回来。
//
// 本夹具用 stub 依赖跑真实编排（lib/run-publish.js），不连站点、不发任何东西：
//   ① done:false → rc=1、progress 记 created、报告落盘；
//   ② 重跑 → 不重复建稿（saveArticle 调用 0 次），只补发布，上线后记 done；
//   ③ 列表里仍是草稿 → 不算上线；
//   ④ publishSite 抛错 → 报告照样落盘且带错误原因；
//   ⑤ 已 done 的批次 → 跳过、不建稿。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-official-site-publish.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runPublish, rowVerdict } = require('../sites/official-site/lib/run-publish');

let pass = 0;
let fail = 0;
const total = 17;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'official-publish-'));
let seq = 0;
function fixture() {
  seq++;
  const dir = path.join(TMP, 'case' + seq);
  fs.mkdirSync(dir, { recursive: true });
  return {
    progressFile: path.join(dir, 'progress.json'),
    reportFile: path.join(dir, 'report.json'),
    items: [{ title: '测试稿一', html: '<p>正文</p>', summary: '摘要' }],
  };
}

function deps(over) {
  const d = {
    pickImages: () => ['a.jpg'],
    uploadImage: async () => ({ id: 'p1', url: '//img/1.jpg' }),
    composeBody: (html) => html,
    absoluteImg: (u) => (u && u.startsWith('//') ? 'https:' + u : u),
    sleep: async () => {},
    saveArticle: async () => ({ IsSuccess: true, NewsId: '123' }),
    publishSite: async () => ({ done: true, Status: 1 }),
    loadNewsList: async () => [{ Id: '123', StatusDesc: '已上线' }],
  };
  return Object.assign(d, over || {});
}

const logger = () => {};
const progress = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const KEY = '测试稿一:official_site';

(async () => {
  // ① 整站发布没完成 ⇒ rc=1、状态 created、报告落盘
  {
    const f = fixture();
    const { report, exitCode } = await runPublish({
      items: f.items, opt: {}, progressFile: f.progressFile, reportFile: f.reportFile,
      enterprise: '测试企业', platform: 'official_site', log: logger,
      deps: deps({ publishSite: async () => ({ done: false, note: '轮询 10 分钟未见完成' }) }),
    });
    await t('done:false ⇒ 退出码 1（旧实现恒 0）', () => assert.strictEqual(exitCode, 1));
    await t('done:false ⇒ progress 记 created，不是 done', () => {
      assert.strictEqual(progress(f.progressFile)[KEY].status, 'created');
      assert.strictEqual(progress(f.progressFile)[KEY].newsId, '123');
    });
    await t('done:false ⇒ 报告统计：created=1 / ok=0 / pendingPublish=1', () => {
      assert.strictEqual(report.created, 1);
      assert.strictEqual(report.ok, 0);
      assert.strictEqual(report.pendingPublish, 1);
    });
    await t('报告文件落盘且保留 NewsId（抛错也不丢）', () => {
      const r = JSON.parse(fs.readFileSync(f.reportFile, 'utf8'));
      assert.strictEqual(r.items[0].id, '123');
      assert.strictEqual(r.pendingPublish, 1);
      assert.strictEqual(r.sitePublish.done, false);
    });
  }

  // ② 重跑只补发布：复用 NewsId，不再建稿
  {
    const f = fixture();
    await runPublish({
      items: f.items, opt: {}, progressFile: f.progressFile, reportFile: f.reportFile,
      enterprise: '测试企业', platform: 'official_site', log: logger,
      deps: deps({ publishSite: async () => ({ done: false }) }),
    });
    let saves = 0;
    const { report, exitCode } = await runPublish({
      items: f.items, opt: {}, progressFile: f.progressFile, reportFile: f.reportFile,
      enterprise: '测试企业', platform: 'official_site', log: logger,
      deps: deps({
        saveArticle: async () => { saves++; return { NewsId: '999' }; },
        publishSite: async () => ({ done: true, Status: 1 }),
        loadNewsList: async () => [{ Id: '123', StatusDesc: '已上线' }],
      }),
    });
    await t('重跑不再调用 saveArticle（只补发布）', () => assert.strictEqual(saves, 0));
    await t('补发布成功后 progress 转 done、退出码 0', () => {
      assert.strictEqual(progress(f.progressFile)[KEY].status, 'done');
      assert.strictEqual(exitCode, 0);
      assert.strictEqual(report.ok, 1);
      assert.strictEqual(report.created, 0);
    });
  }

  // ③ 列表里还是草稿 ⇒ 不算上线
  {
    const f = fixture();
    const { report, exitCode } = await runPublish({
      items: f.items, opt: {}, progressFile: f.progressFile, reportFile: f.reportFile,
      enterprise: '测试企业', platform: 'official_site', log: logger,
      deps: deps({ loadNewsList: async () => [{ Id: '123', StatusDesc: '草稿' }] }),
    });
    await t('列表状态=草稿 ⇒ pendingPublish=1、rc=1、progress 仍是 created', () => {
      assert.strictEqual(report.pendingPublish, 1);
      assert.strictEqual(exitCode, 1);
      assert.strictEqual(progress(f.progressFile)[KEY].status, 'created');
    });
  }

  // ④ publishSite 抛错：报告先落盘，异常不会带走已建稿的 id
  {
    const f = fixture();
    const { report, exitCode } = await runPublish({
      items: f.items, opt: {}, progressFile: f.progressFile, reportFile: f.reportFile,
      enterprise: '测试企业', platform: 'official_site', log: logger,
      deps: deps({ publishSite: async () => { throw new Error('ECONNRESET 站点超时'); } }),
    });
    await t('publishSite 抛错 ⇒ rc=1 且报告写得出', () => {
      assert.strictEqual(exitCode, 1);
      const r = JSON.parse(fs.readFileSync(f.reportFile, 'utf8'));
      assert(/ECONNRESET/.test(r.sitePublish.error), JSON.stringify(r.sitePublish));
      assert.strictEqual(r.items[0].id, '123');
    });
  }

  // ⑤ 已 done 的批次：跳过、不建稿
  {
    const f = fixture();
    fs.writeFileSync(f.progressFile, JSON.stringify({ [KEY]: { status: 'done', newsId: '100' } }), 'utf8');
    let saves = 0;
    const { report, exitCode } = await runPublish({
      items: f.items, opt: {}, progressFile: f.progressFile, reportFile: f.reportFile,
      enterprise: '测试企业', platform: 'official_site', log: logger,
      deps: deps({ saveArticle: async () => { saves++; return { NewsId: '101' }; } }),
    });
    await t('已 done ⇒ 跳过、不建稿、不触发整站发布、rc=0', () => {
      assert.strictEqual(saves, 0);
      assert.strictEqual(report.skipped, 1);
      assert.strictEqual(report.sitePublish, undefined);
      assert.strictEqual(exitCode, 0);
    });
  }

  // ⑥ 状态判据的纯函数边界
  await t('rowVerdict：已上线=线上；下线/驳回=否；无状态字段按命中认但标 unknown', () => {
    assert.strictEqual(rowVerdict({ StatusDesc: '已上线' }).online, true);
    assert.strictEqual(rowVerdict({ StatusDesc: '已下线' }).online, false);
    assert.strictEqual(rowVerdict({ StatusDesc: '驳回' }).online, false);
    assert.strictEqual(rowVerdict({ Published: 'false' }).online, false);
    const noStatus = rowVerdict({ Id: '1' });
    assert.strictEqual(noStatus.online, true);
    assert.strictEqual(noStatus.unknown, true);
  });
  await t('dry-run 不写断点、不建稿', async () => {
    const f = fixture();
    let saves = 0;
    const { exitCode } = await runPublish({
      items: f.items, opt: { dryRun: true }, progressFile: f.progressFile, reportFile: f.reportFile,
      enterprise: '测试企业', platform: 'official_site', log: logger,
      deps: deps({ saveArticle: async () => { saves++; return { NewsId: '1' }; } }),
    });
    assert.strictEqual(saves, 0);
    assert.strictEqual(fs.existsSync(f.progressFile), false);
    assert.strictEqual(exitCode, 0);
  });

  // 1127 事故：composeBody 只认 h2/h3/p，`<ul>` 列表与块外裸文本被整段吃掉
  // （11-26 十篇的「三条要点」在官网上全没了，正文照样通顺，藏了三天）。锁死不许回退。
  await t('composeBody 不丢列表、图片数与字数一致', async () => {
    const { composeBody } = require('../sites/official-site/lib/compose');
    const plain = (h) => String(h).replace(/<[^>]+>/g, '').replace(/\s+/g, '');
    const html = '<p>开头一段足够长的正文，用来占位测试。</p><h2>小标题</h2>'
      + '<ul><li>要点一：不能丢</li><li>要点二：也不能丢</li></ul>'
      + '<p>结尾一段也不算短，同样要留下来。</p>';
    const body = composeBody(html, ['https://x/a.jpg', 'https://x/b.jpg', 'https://x/c.jpg']);
    assert.ok(body.includes('<ul>'), '列表被吃掉');
    assert.ok(body.includes('要点二：也不能丢'), '列表项被吃掉');
    assert.strictEqual(plain(body).length, plain(html).length, '正文字数不一致 ⇒ 有块被丢');
    assert.strictEqual((body.match(/<img /g) || []).length, 3, '配图数不对');
  });

  await t('composeBody 保留块外裸文本', async () => {
    const { composeBody } = require('../sites/official-site/lib/compose');
    const plain = (h) => String(h).replace(/<[^>]+>/g, '').replace(/\s+/g, '');
    const html = '裸文字一段，不在任何标签里，也不能丢。<p>正常段落。</p>';
    const body = composeBody(html, []);
    assert.ok(plain(body).includes('裸文字一段'), '块外文本丢了');
    assert.strictEqual(plain(body).length, plain(html).length);
  });

  await t('splitBlocks 覆盖 ul/ol/table/blockquote', async () => {
    const { splitBlocks } = require('../sites/official-site/lib/compose');
    const html = '<p>a</p><ul><li>b</li></ul><ol><li>c</li></ol>'
      + '<table><tr><td>d</td></tr></table><blockquote>e</blockquote>';
    assert.strictEqual(splitBlocks(html).length, 5, '块数不对：' + splitBlocks(html).length);
  });

  // 1127：正文回读门要接进每天的真流程（`verify-body.js --day`），靠 planForDay 组计划。
  // 组错了＝门形同虚设（第一版只认回补报告，日常跑根本没有那份报告）。
  await t('planForDay：报告 id 优先、跳过项回落断点、两处都没有进 missing', async () => {
    const { planForDay } = require('../sites/official-site/lib/verify-plan');
    const r = planForDay(
      ['甲', '乙', '丙'],
      [{ title: '甲', id: '101' }, { title: '乙', skipped: true }],
      { '甲:official_site': { status: 'done', newsId: '999' }, '乙:official_site': { status: 'done', newsId: '202' } },
    );
    assert.deepStrictEqual(r.plan.map((x) => [x.title, x.id]), [['甲', '101'], ['乙', '202']]);
    assert.deepStrictEqual(r.missing, ['丙']);
  });

  await t('planForDay：10 篇全有时 missing 为空、顺序跟批次走', async () => {
    const { planForDay } = require('../sites/official-site/lib/verify-plan');
    const titles = Array.from({ length: 10 }, (_, i) => '稿' + i);
    const r = planForDay(titles, titles.map((t, i) => ({ title: t, id: String(1000 + i) })), {});
    assert.strictEqual(r.plan.length, 10);
    assert.deepStrictEqual(r.missing, []);
    assert.strictEqual(r.plan[9].id, '1009');
  });

  await t('midProbe：整篇 55% 处起标点则顺延，取到的是 24 字正文', async () => {
    const { midProbe } = require('../sites/official-site/lib/verify-plan');
    const text = 'A'.repeat(110) + '，，，' + 'B'.repeat(87);   // 200 字，55% = 110 正落在逗号上
    const probe = midProbe(text);
    assert.strictEqual(probe.length, 24);
    assert.strictEqual(probe[0], 'B', '没跳过开头标点：' + probe.slice(0, 4));
    assert.ok(text.includes(probe));
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\ntest-official-site-publish：${pass}/${total} 通过`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('夹具异常：', e); process.exit(1); });
