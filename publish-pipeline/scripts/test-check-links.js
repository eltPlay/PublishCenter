#!/usr/bin/env node
'use strict';
/*
 * test-check-links.js —— check_links.js 的回归测试（1210，纯本地夹具，**不打真站**）。
 *
 * 守的是这些判据（任何一条失效都会让巡检变成「看着全绿其实什么都没验」）：
 *   ① 限流硬线：配置写并发 50/超时 60s 也收回到 ≤3 与 15s；跑完用**实测**并发峰值与最小间隔复述一遍。
 *   ② 分页停判：栏目下一页若重复给同一批条目就停（PbootCMS 忽略分页参数时会无限返回第 1 页）。
 *   ③ 详情页正文里的内链必须被扫到（1210 那 35 条断链全藏在详情页正文，只扫栏目页＝恒绿）。
 *   ④ 404/5xx/超时都进 red 且退码 1；一个栏目页都抓不到时退 3——**不许**把「没抓到」印成「0 断链」。
 *   ⑤ 台账扫描：迁移映射按文档表格解析，旧链点名到「文件+行号+该换成哪个新址」，同文件同链去重计 hits；
 *      映射表形变了（解析 0 行）＝退 3。
 *   ⑥ 只读：台账扫描期间任何 writeFileSync 调用都算失效（夹具把写盘函数换成抛错来证明）。
 *   ⑦ 发货配置自证：仓库里那份 link-inspection.json 解析得过、栏目非空、映射正本存在且解析出 expectCount 行。
 *   ⑧ CSV/URL 判据：BOM、转义、urlKey 保路径大小写、中文标点不吃进 URL、相对地址归一。
 * 用法：runtime\node\node.exe publish-pipeline\scripts\test-check-links.js
 * 退出码：0=全过 / 1=有 FAIL
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const cl = require('./check_links');
const dl = require('../lib/doc-links');

const WS_REAL = path.resolve(__dirname, '..', '..');

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e)); }
}
const W = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, 'utf8'); return p; };

/* ------------------------------ 本地假站 ------------------------------ */

const ROUTES = {
  '/col/': `<a href="/col_2/">2</a><a href="/col/1.html">1</a><a href="/col/2.html">2</a><a href="/gone.html">断</a><a href="https://elsewhere.example/x.html">外链</a><a href="/static/a.css">样式</a>`,
  '/col_2/': `<a href="/col/1.html">1</a><a href="/col/2.html">2</a>`,          // 与第 1 页同条目 ⇒ 该停
  '/col/1.html': `<a href="/industry-trends/177.html">旧链</a><a href="/purchase-knowledge/177.html">新链</a><a href="/5xx.html">炸</a>`,
  '/col/2.html': `<a href="/slow">慢</a>`,
  '/purchase-knowledge/177.html': { body: 'ok' },
  '/5xx.html': { status: 503, body: 'boom' }
};

function startServer() {
  const hits = [];
  const srv = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    hits.push(u);
    if (u === '/slow') { res.writeHead(200, { 'content-type': 'text/html' }); return; }        // 永不结束 ⇒ 超时分支
    const r = ROUTES[u];
    const v = typeof r === 'string' ? { body: r } : r;
    if (v) { res.writeHead(v.status || 200, { 'content-type': 'text/html; charset=utf-8' }); res.end(v.body || ''); return; }
    // 新栏目下的详情页都算活着（映射表里 177/181 两条的「新址」都要 200，否则验链用例会误红）
    if (/^\/purchase-knowledge\/\d+\.html$/.test(u)) { res.writeHead(200, { 'content-type': 'text/html' }); res.end('ok'); return; }
    res.writeHead(404, { 'content-type': 'text/html' }); res.end('nope');
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, hits })));
}

/* ------------------------------ 夹具工作空间 ------------------------------ */

const MAPPING_DOC = `# 示例企业F官网「行业动态」栏目盘点（夹具）

## 六、迁移执行结果（夹具）

| # | 标题 | 原栏目 | 新栏目 | 正文长度前后 | 新 URL |
|---|---|---|---|---|---|
| 177 | 第一次买情趣用品，先看这 5 点 | 行业动态 | 选购知识 | 944→944（未动） | {BASE}/purchase-knowledge/177.html |
| 181 | 看参数不如看场景 | 行业动态 | 选购知识 | 1232→1232（未动） | {BASE}/purchase-knowledge/181.html |

（留痕：迁移前地址是 {BASE}/industry-trends/177.html，写在正本表格外，不作为待修引用）
`;

function makeWorkspace(base) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-links-'));
  const docRel = '产物库/文档/示例企业F/盘点-夹具.md';
  W(path.join(root, docRel), MAPPING_DOC.replace(/\{BASE\}/g, base));
  W(path.join(root, '产物库/文档/示例企业F/成稿-带旧链.md'),
    `# 成稿\n\n发布 https://x.example/a.html 与 ${base}/industry-trends/177.html，\n另见 ${base}/industry-trends/181.html（同一条再来一次 ${base}/industry-trends/181.html）\n还有一条没迁的 ${base}/industry-trends/999.html\n`);
  W(path.join(root, '产物库/文档/_归档/历史-带旧链.md'), `归档里也有一条 ${base}/industry-trends/177.html\n`);
  W(path.join(root, '产物库/文档/示例企业A/正常.md'), `正常链接 ${base}/purchase-knowledge/177.html 与 https://other.example/keep.htm\n`);
  W(path.join(root, 'publish-pipeline/config.json'), '{}');            // wsroot 的根判据：让夹具目录自成一根
  const cfg = {
    version: 1,
    fetch: { concurrency: 50, timeoutMs: 60000, delayMs: 50, maxRedirects: 3, userAgent: 'fixture' },
    outDir: '临时文件/链接巡检',
    sites: { ouyasi: { label: '夹具站', base, host: base.replace(/^https?:\/\//, ''), firstPagePattern: '/{column}/', pagePattern: '/{column}_{page}/', maxPages: 6, detail: true, columns: ['col', 'empty'] } },
    ledger: {
      roots: ['产物库/文档'], exts: ['.md'], skipDirs: ['node_modules'], archiveHints: ['_归档'],
      maxFileBytes: 4 * 1024 * 1024, maxFiles: 20000, site: 'ouyasi', mappingDoc: docRel,
      oldDir: 'industry-trends', newDir: 'purchase-knowledge', expectCount: 2
    }
  };
  const config = W(path.join(root, 'publish-pipeline/config/link-inspection.json'), JSON.stringify(cfg, null, 2));
  return { root, config, docRel };
}

/* ------------------------------ 用例 ------------------------------ */

async function main() {
  await check('① 配置写并发 50/超时 60s 也收回到 ≤3 与 15s，间隔有下限', () => {
    const fo = cl.fetchOpts({ fetch: { concurrency: 50, timeoutMs: 60000, delayMs: 0 } }, {});
    assert.strictEqual(fo.concurrency, 3);
    assert.strictEqual(fo.timeoutMs, 15000);
    assert.ok(fo.delayMs >= 50, 'delay 下限 50ms，实际 ' + fo.delayMs);
    const fo2 = cl.fetchOpts({ fetch: { concurrency: 2, timeoutMs: 3000, delayMs: 200 } }, { concurrency: 1, timeout: 100000, delay: 5 });
    assert.deepStrictEqual([fo2.concurrency, fo2.timeoutMs, fo2.delayMs], [1, 15000, 50]);
  });

  await check('①b 非法 scope／未知参数／缺 scope 都判用法 2', async () => {
    assert.strictEqual(await cl.run(['--scope', 'nope']), 2);
    assert.strictEqual(await cl.run(['--scope', 'site', '--bogus']), 2);
    assert.strictEqual(await cl.run([]), 2, '没给 --scope 也要判用法，不许静默当全绿');
    assert.strictEqual(await cl.run(['--help']), 0);
  });

  const { srv, port, hits } = await startServer();
  const base = `http://127.0.0.1:${port}`;
  const ws = makeWorkspace(base);
  const out = path.join(ws.root, '临时文件/巡检出');
  const quiet = ['--quiet'];

  await check('②③④ 抓栏目分页＋详情页：404/5xx/超时都进 red，旧链带新址与来源页', async () => {
    const cfg = cl.loadConfig(ws.root, ws.config);
    const mapping = dl.readMigrationMapping({ root: ws.root, file: path.join(ws.root, ws.docRel), oldDir: 'industry-trends', newDir: 'purchase-knowledge' });
    assert.strictEqual(mapping.count, 2, '夹具映射应有 2 行');
    const fo = cl.fetchOpts(cfg, { timeout: 1200 });
    const res = await cl.crawlSite(cfg.sites.ouyasi, cfg, { columns: ['col'], maxPages: 6, detail: true, limit: 0 }, { ...fo, timeoutMs: 1200 }, mapping);
    assert.ok(!res.error, '夹具站能抓到页面：' + res.error);
    assert.ok(res.pages >= 3, '栏目页 + 2 个详情页都该读过，实际 ' + res.pages);
    assert.ok(res.stats.maxActive <= 3, '并发峰值 ' + res.stats.maxActive);
    assert.ok(res.stats.minGapMs == null || res.stats.minGapMs >= 45, '最小间隔 ' + res.stats.minGapMs);
    const by = {}; for (const r of res.rows) by[r.url.replace(base, '')] = r.verdict;
    assert.strictEqual(by['/gone.html'], 'not-found', JSON.stringify(by));
    assert.strictEqual(by['/5xx.html'], 'server');
    assert.strictEqual(by['/industry-trends/177.html'], 'not-found', '站内旧链要被抓过并判 404');
    assert.strictEqual(by['/purchase-knowledge/177.html'], 'ok');
    assert.strictEqual(by['/slow'], 'timeout', '详情页正文里的 /slow 必须被补抓并判超时');
    assert.ok(!Object.keys(by).some((u) => u.includes('elsewhere')), '外链不进站内巡检');
    assert.ok(!Object.keys(by).some((u) => u.endsWith('.css')), '静态资源不算站内链接');
    assert.strictEqual(res.oldLinks.length, 1, '站内指向已迁篇目的旧链 1 条：' + JSON.stringify(res.oldLinks.map((r) => r.url)));
    const old = res.oldLinks[0];
    assert.strictEqual(old.suggest, `${base}/purchase-knowledge/177.html`, '旧链要给出该换成的新址');
    assert.ok(old.sourcePages.includes('/col/1.html'), '旧链要留下来源页：' + old.sourcePages);
    assert.ok(res.red.some((r) => r.verdict === 'timeout') && res.red.some((r) => r.verdict === 'not-found'), 'red 要同时含超时与 404');
  });

  await check('②b 分页重复给同一批条目时停下（不多抓一页、同页不重抓）', () => {
    assert.strictEqual(hits.includes('/col_3/'), false, '/col_2 与 /col 条目相同 ⇒ 不该再往 /col_3');
    assert.strictEqual(hits.filter((h) => h === '/col/').length, 1, '同一 URL 不该被抓两次：' + hits.join(','));
  });

  await check('④b CLI 端到端：--scope site 有断链时退码 1 并落 JSON/CSV', async () => {
    const code = await cl.run(['--scope', 'site', '--config', ws.config, '--root', ws.root, '--out', out, '--date', '20261210', '--timeout', '1200', ...quiet]);
    assert.strictEqual(code, 1, 'site 有 404/超时 ⇒ 判 1，实得 ' + code);
    const j = JSON.parse(fs.readFileSync(path.join(out, '20261210/链接巡检-site-20261210.json'), 'utf8'));
    assert.ok(j.site.rows.length > 0 && j.site.verdicts['not-found'] >= 1, JSON.stringify(j.site.verdicts));
    const csv = fs.readFileSync(path.join(out, '20261210/链接巡检-site-20261210.csv'), 'utf8');
    assert.strictEqual(csv.charCodeAt(0), 0xFEFF, 'CSV 要带 BOM（Excel 打开中文才不乱）');
    assert.ok(csv.includes('url,kind,status,verdict'), csv.slice(0, 80));
  });

  await check('④c 域名打不开＝退 3，不印「0 断链」', async () => {
    const cfg = JSON.parse(fs.readFileSync(ws.config, 'utf8'));
    cfg.sites.ouyasi.base = 'http://127.0.0.1:1';               // 端口没人听
    cfg.sites.ouyasi.host = '127.0.0.1:1';
    const dead = W(path.join(ws.root, '临时文件/dead-config.json'), JSON.stringify(cfg));
    const code = await cl.run(['--scope', 'site', '--config', dead, '--root', ws.root, '--out', out, '--date', '20261211', '--timeout', '1500', ...quiet]);
    assert.strictEqual(code, 3, '抓不到任何栏目页要判 3（数据源），不能判 0');
    const j = JSON.parse(fs.readFileSync(path.join(out, '20261211/链接巡检-site-20261211.json'), 'utf8'));
    assert.ok(/一个栏目页都没抓到/.test(j.site.error || ''), j.site.error);
  });

  await check('⑤ 台账扫描：旧链点名到文件+行+新址，同链去重计 hits，未迁 id 不误报', () => {
    const cfg = cl.loadConfig(ws.root, ws.config);
    const l = cl.auditLedger(cfg, { root: ws.root });
    assert.strictEqual(l.mapping.count, 2);
    assert.ok(l.filesScanned >= 4, '夹具文件都要扫到，实际 ' + l.filesScanned);
    const old = l.findings;
    assert.strictEqual(old.length, 4, '成稿 177+181、归档 177、映射正本留痕 177：' + JSON.stringify(old.map((f) => f.file + ':' + f.zone)));
    assert.strictEqual(l.actionable, 3, '映射正本自己那份旧 URL 是留痕，不占待修位：' + JSON.stringify(old.map((f) => [f.file, f.zone])));
    assert.strictEqual(l.recordOnly, 1);
    assert.ok(old.some((f) => f.zone === 'source'), '正本内的那条要标 zone=source');
    assert.ok(old.every((f) => f.suggest.includes('/purchase-knowledge/')), '每条旧链都要带新址');
    const dup = old.find((f) => f.file.includes('成稿-带旧链') && f.url.includes('181'));
    assert.strictEqual(dup.hits, 2, '同一文件同一链接去重成一行、hits 记次数，实得 ' + JSON.stringify(dup));
    assert.strictEqual(l.affectedFiles, 2);
    assert.ok(old.some((f) => f.zone === 'archive'), '归档件要标 zone=archive');
    assert.ok(l.unmovedOldLinks.some((u) => u.includes('/999.html')), '不在映射表里的旧目录链接只报「未迁」，不判成旧链');
    assert.ok(l.byKind['new-ok'] >= 1 && l.byKind.external >= 2, JSON.stringify(l.byKind));
  });

  await check('⑤b 映射表形变了（解析 0 行）＝退 3，绝不静默当「没有旧链」', async () => {
    const cfg = JSON.parse(fs.readFileSync(ws.config, 'utf8'));
    const broken = '产物库/文档/示例企业F/盘点-坏表.md';
    W(path.join(ws.root, broken), '# 盘点\n\n| id | 标题 |\n|---|---|\n| 177 | 表形变了，没有新 URL 列 |\n');
    cfg.ledger.mappingDoc = broken;
    const f = W(path.join(ws.root, '临时文件/bad-config.json'), JSON.stringify(cfg));
    const l = cl.auditLedger(cl.loadConfig(ws.root, f), { root: ws.root });
    assert.strictEqual(l.mapping.count, 0);
    assert.ok(l.mapping.errors.length, '要出声：' + JSON.stringify(l.mapping.errors));
    const code = await cl.run(['--scope', 'ledger', '--config', f, '--root', ws.root, '--out', out, '--date', '20261212', ...quiet]);
    assert.strictEqual(code, 3, '映射解析不出 ⇒ 判 3，实得 ' + code);
  });

  await check('⑤c --verify 旧址/新址都抓一遍（旧址该 4xx、新址该 200），不符预期才出声', async () => {
    const cfg = cl.loadConfig(ws.root, ws.config);
    const fo = { ...cl.fetchOpts(cfg, { timeout: 1500 }), delayMs: 50 };
    const audit = cl.auditLedger(cfg, { root: ws.root });
    const v = await cl.verifyLedger(audit, cfg, { verifyLimit: 20 }, fo);
    assert.strictEqual(v.checked, 4, '2 条唯一旧址 + 2 条新址，实得 ' + v.checked);
    assert.strictEqual(v.bad.length, 0, '夹具里旧址确实 404、新址确实 200：' + JSON.stringify(v.rows));
    const wrong = await cl.verifyLedger({ findings: [{ url: `${base}/purchase-knowledge/177.html`, suggest: `${base}/purchase-knowledge/177.html` }] }, cfg, { verifyLimit: 5 }, fo);
    assert.ok(wrong.bad.length >= 1, '旧址其实还活着时验链要判红（防「以为迁走了其实没迁」）');
  });

  await check('⑥ 台账扫描全程只读：把 writeFileSync 换成抛错，扫描照样跑完且没触发', () => {
    const cfg = cl.loadConfig(WS_REAL, undefined);
    const orig = fs.writeFileSync;
    const touched = [];
    fs.writeFileSync = (...a) => { touched.push(String(a[0])); throw new Error('测试期间禁写'); };
    try {
      const l = cl.auditLedger(cfg, { root: WS_REAL, roots: ['规范'] });
      assert.ok(l.filesScanned > 0, '规范册要扫到文件，实际 ' + l.filesScanned);
    } finally { fs.writeFileSync = orig; }
    assert.deepStrictEqual(touched, [], 'auditLedger 里出现任何写盘都算越界：' + touched.join(','));
  });

  await check('⑦ 发货配置自证：站点/栏目/映射正本都在，且解析出 expectCount 行', () => {
    const cfg = cl.loadConfig(WS_REAL, undefined);
    assert.ok(cfg.sites.ouyasi && /^https:\/\//.test(cfg.sites.ouyasi.base), '站点 base 必须是 https');
    assert.ok(Array.isArray(cfg.sites.ouyasi.columns) && cfg.sites.ouyasi.columns.length >= 3, '栏目清单不能空');
    assert.ok(cfg.sites.ouyasi.columns.includes('industry-trends') && cfg.sites.ouyasi.columns.includes('purchase-knowledge'), '迁移涉及的两个栏目必须在册');
    const m = dl.readMigrationMapping({ root: WS_REAL, file: cfg.ledger.mappingDoc, oldDir: cfg.ledger.oldDir, newDir: cfg.ledger.newDir, expectCount: cfg.ledger.expectCount });
    assert.strictEqual(m.count, cfg.ledger.expectCount, `映射正本解析 ${m.count} 行，与文档声明 ${cfg.ledger.expectCount} 不符：${m.errors.join('；')}`);
    assert.ok(fs.existsSync(path.join(WS_REAL, cfg.outDir.replace(/\/.*$/, ''))), '输出根目录存在');
  });

  await check('⑧ CSV 转义：含逗号/引号/换行的字段不会串列', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-csv-'));
    const f = path.join(dir, 'a.csv');
    dl.writeCsv(f, ['file', 'note'], [{ file: 'a,b.md', note: '他说"好"' }, { file: 'c.md', note: 'x\ny' }]);
    const txt = fs.readFileSync(f, 'utf8');
    assert.ok(txt.includes('"a,b.md"'), txt);
    assert.ok(txt.includes('"他说""好"""'), txt);
    assert.ok(/"x\r?\ny"/.test(txt), txt);
  });

  await check('⑧b urlKey 保路径大小写、去 fragment 与末尾斜杠；中文标点不吃进 URL', () => {
    assert.strictEqual(dl.urlKey('https://Www.示例企业F.NET/Industry/296.html#x'), 'https://www.示例企业F.net/Industry/296.html');
    assert.strictEqual(dl.urlKey('https://www.示例企业F.net/col/'), 'https://www.示例企业F.net/col');
    assert.deepStrictEqual(
      dl.extractUrls('见 https://www.示例企业F.net/industry-trends/177.html）、以及 http://a.com/x.png。').map((g) => g.url),
      ['https://www.示例企业F.net/industry-trends/177.html', 'http://a.com/x.png']);
  });

  await check('⑧c resolveHref／parseHrefs：相对、协议相对、锚点与 mailto', () => {
    const p = 'https://www.示例企业F.net/col/1.html';
    assert.strictEqual(dl.resolveHref('/a/b.html', p), 'https://www.示例企业F.net/a/b.html');
    assert.strictEqual(dl.resolveHref('c.html', p), 'https://www.示例企业F.net/col/c.html');
    assert.strictEqual(dl.resolveHref('//cdn.example/x.js', p), 'https://cdn.example/x.js');
    assert.deepStrictEqual(dl.parseHrefs('<a href="#top">x</a><a href="mailto:a@b.c">y</a><a href="/ok">z</a>'), ['/ok']);
  });

  await check('⑧d --dry-run 不写盘、退码 0', async () => {
    const dir = path.join(ws.root, '临时文件/dry-out');
    const code = await cl.run(['--scope', 'all', '--config', ws.config, '--root', ws.root, '--out', dir, '--date', '20261213', '--dry-run', ...quiet]);
    assert.strictEqual(code, 0);
    assert.strictEqual(fs.existsSync(dir), false, 'dry-run 不许建输出目录');
  });

  await check('⑨ walkTextFiles 不跟随 junction/symlink（下钻会把盘外目录吸进扫描面）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-walk-'));
    W(path.join(dir, 'a.md'), 'x');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    W(path.join(dir, 'sub', 'b.md'), 'y');
    const r = dl.walkTextFiles(dir, { exts: ['.md'] });
    assert.strictEqual(r.files.length, 2, JSON.stringify(r.files.map((f) => f.rel)));
    try { fs.symlinkSync(path.join(dir, 'sub'), path.join(dir, 'link'), 'junction'); } catch (e) { return; }   // 无权限建链接时不假判
    const r2 = dl.walkTextFiles(dir, { exts: ['.md'] });
    assert.ok(!r2.files.some((f) => f.rel.startsWith('link')), '链接位不许被下钻：' + r2.files.map((f) => f.rel).join(','));
  });

  srv.close();
  console.log(`\ncheck_links 夹具测试：${pass} 过 / ${fail} 红`);
  return fail ? 1 : 0;
}

main().then((c) => process.exit(c)).catch((e) => { console.error('测试自身崩了：' + (e && e.stack || e)); process.exit(1); });
