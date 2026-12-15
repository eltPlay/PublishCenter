'use strict';
/**
 * test-publish-task.js —— 统一发布任务入口的夹具（1211 Phase 2）
 *
 * 用临时根造两个假底层脚本：
 *   工具脚本/example_f_site_publish.js
 *   .workbuddy/skills/geo-article-publish/scripts/media_batch_publish.js
 * 断言：任务校验、dry-run/apply 参数、结果解析、退码、结果文件和事件 JSONL。
 *
 * 用法：runtime\node\node.exe publish-pipeline\scripts\test-publish-task.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  normalizeDate, loadTask, taskFromArgs, runTask,
} = require(path.join(__dirname, '..', 'lib', 'publish-task'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-task-'));
const ROOT = path.join(TMP, 'ws');
const DATE = '2026-12-11';
const SITE_SCRIPT = path.join(ROOT, '工具脚本', 'example_f_site_publish.js');
const MEDIA_SCRIPT = path.join(ROOT, '.workbuddy', 'skills', 'geo-article-publish', 'scripts', 'media_batch_publish.js');
const PAYLOAD = path.join(TMP, 'site-payload.json');
const MAPPING = path.join(TMP, 'mapping.json');
const PLAN = path.join(TMP, 'media_plan.json');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

fs.mkdirSync(path.join(ROOT, 'publish-pipeline', 'out', 'tasks'), { recursive: true });
write(PAYLOAD, JSON.stringify([
  { type: 'news', title: 'A', html: '<p>a</p>' },
  { type: 'news', title: 'B', html: '<p>b</p>' },
], null, 1));
write(MAPPING, JSON.stringify({ articles: [{ index: 1, title: 'A', articleId: 11 }, { index: 2, title: 'B', articleId: 22 }] }, null, 1));
write(PLAN, JSON.stringify({ enterprise: '示例企业F', media: [{ name: 'M1' }, { name: 'M2' }] }, null, 1));

write(SITE_SCRIPT, `'use strict';
const args = process.argv.slice(2);
const has = (x) => args.includes(x);
const arg = (x) => args[args.indexOf(x) + 1];
if (!arg('--publish')) { console.log('NO_PUBLISH'); process.exit(2); }
const mode = process.env.FAKE_SITE_MODE || 'done';
if (mode === 'blocked') { console.log('NEED_HUMAN_LOGIN'); process.exit(3); }
if (has('--dry-run')) {
  if (mode === 'dryfail') { console.log('PAYLOAD_MIX_REJECTED'); process.exit(1); }
  console.log(JSON.stringify({ ok: true, title: 'A', dry: true }));
  console.log(JSON.stringify({ ok: true, title: 'B', dry: true }));
  process.exit(0);
}
if (mode === 'partial') {
  console.log(JSON.stringify({ ok: true, title: 'A', front: { url: 'https://www.示例企业F.net/purchase-knowledge/1.html' } }));
  console.log(JSON.stringify({ ok: false, title: 'B', err: 'boom' }));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, title: 'A', front: { url: 'https://www.示例企业F.net/purchase-knowledge/1.html' } }));
console.log(JSON.stringify({ ok: true, title: 'B', front: { url: 'https://www.示例企业F.net/purchase-knowledge/2.html' } }));
process.exit(0);
`);

write(MEDIA_SCRIPT, `'use strict';
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const has = (x) => args.includes(x);
const arg = (x) => args[args.indexOf(x) + 1];
if (!arg('--mapping')) { console.log('NO_MAPPING'); process.exit(2); }
if (!arg('--enterprise')) { console.log('NO_ENTERPRISE'); process.exit(2); }
if (has('--dry-run')) {
  if (process.env.FAKE_MEDIA_MODE === 'dryfail') { console.log('FATAL 配额不足'); process.exit(1); }
  console.log('DRY OK（未建单、未扣费）');
  process.exit(0);
}
const out = path.join(path.dirname(path.resolve(arg('--mapping'))), 'media_orders.json');
fs.writeFileSync(out, JSON.stringify({ enterprise: arg('--enterprise'), date: '2026-12-11', orders: [{ taskId: 1 }, { taskId: 2 }] }, null, 1), 'utf8');
console.log('DONE 2/2 → ' + out);
process.exit(0);
`);

function makeTask(kind) {
  const raw = {
    schema: 1,
    kind,
    date: DATE,
    enterprise: '示例企业F',
    input: kind === 'site.ouyasi' ? PAYLOAD : MAPPING,
    planned: 2,
    options: kind === 'media.order' ? { plan: PLAN } : {},
  };
  const file = path.join(TMP, kind.replace(/\./g, '-') + '.json');
  write(file, JSON.stringify(raw, null, 1));
  return file;
}

let pass = 0;
let fail = 0;
let skipped = 0;
function ok(name, fn, skipReason) {
  if (skipReason) { skipped++; console.log('  SKIP ' + name + ' → ' + skipReason); return; }
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' → ' + (e && e.message ? e.message : e)); }
}

ok('日期兼容 YYYYMMDD / YYYY-MM-DD，非法日期返回 null', () => {
  assert.strictEqual(normalizeDate('20261211'), DATE);
  assert.strictEqual(normalizeDate(DATE), DATE);
  assert.strictEqual(normalizeDate('2026-13-99'), null);
});

ok('任务 JSON 校验：kind 不符 / 缺 input 必报错', () => {
  const siteFile = makeTask('site.ouyasi');
  assert.throws(() => loadTask(siteFile, ROOT, 'media.order'), /kind=site\.ouyasi/);
  const bad = path.join(TMP, 'bad-task.json');
  write(bad, JSON.stringify({ schema: 1, kind: 'site.ouyasi', date: DATE, enterprise: 'X' }));
  assert.throws(() => loadTask(bad, ROOT, 'site.ouyasi'), /缺 input/);
  assert.throws(() => taskFromArgs('site.ouyasi', { enterprise: 'X', date: DATE }, ROOT), /缺 --input/);
  const both = path.join(TMP, 'both-task.json');
  write(both, JSON.stringify({ schema: 1, kind: 'media.order', date: DATE, enterprise: 'X', input: MAPPING, options: { plan: PLAN, media: 'M1' } }));
  assert.throws(() => loadTask(both, ROOT, 'media.order'), /只能二选一/);
});

ok('site dry-run：参数带 --dry-run，结果 dry-run / done 0', () => {
  const task = loadTask(makeTask('site.ouyasi'), ROOT, 'site.ouyasi');
  const { result, exitCode } = runTask(task, { apply: false, root: ROOT });
  assert.strictEqual(exitCode, 0);
  assert.strictEqual(result.status, 'dry-run');
  assert.strictEqual(result.dryRun, true);
  assert.strictEqual(result.planned, 2);
  assert.strictEqual(result.done, 0);
  assert.ok(result.underlying.args.includes('--dry-run'));
  assert.ok(fs.existsSync(path.join(ROOT, 'publish-pipeline', 'out', 'tasks', DATE, 'site-ouyasi-示例企业F.json')));
});

ok('site dry-run 预检失败：status failed / failed 1', () => {
  const old = process.env.FAKE_SITE_MODE;
  process.env.FAKE_SITE_MODE = 'dryfail';
  try {
    const task = loadTask(makeTask('site.ouyasi'), ROOT, 'site.ouyasi');
    const { result, exitCode } = runTask(task, { apply: false, root: ROOT });
    assert.strictEqual(exitCode, 1);
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(result.failed, 1);
    assert.match(result.note, /PAYLOAD_MIX_REJECTED/);
  } finally {
    if (old === undefined) delete process.env.FAKE_SITE_MODE; else process.env.FAKE_SITE_MODE = old;
  }
});

ok('site apply partial：done 1 / failed 1 / urls 1 / 退 1', () => {
  const old = process.env.FAKE_SITE_MODE;
  process.env.FAKE_SITE_MODE = 'partial';
  try {
    const task = loadTask(makeTask('site.ouyasi'), ROOT, 'site.ouyasi');
    const { result, exitCode } = runTask(task, { apply: true, root: ROOT });
    assert.strictEqual(exitCode, 1);
    assert.strictEqual(result.status, 'partial');
    assert.strictEqual(result.done, 1);
    assert.strictEqual(result.failed, 1);
    assert.strictEqual(result.urls.length, 1);
    assert.ok(!result.underlying.args.includes('--dry-run'));
  } finally {
    if (old === undefined) delete process.env.FAKE_SITE_MODE; else process.env.FAKE_SITE_MODE = old;
  }
});

ok('site apply done：done 2 / published 2 / 退 0', () => {
  const old = process.env.FAKE_SITE_MODE;
  process.env.FAKE_SITE_MODE = 'done';
  try {
    const task = loadTask(makeTask('site.ouyasi'), ROOT, 'site.ouyasi');
    const { result, exitCode } = runTask(task, { apply: true, root: ROOT });
    assert.strictEqual(exitCode, 0);
    assert.strictEqual(result.status, 'done');
    assert.strictEqual(result.done, 2);
    assert.strictEqual(result.published, 2);
    assert.strictEqual(result.urls.length, 2);
  } finally {
    if (old === undefined) delete process.env.FAKE_SITE_MODE; else process.env.FAKE_SITE_MODE = old;
  }
});

ok('site 需人工登录：status blocked / 退 3', () => {
  const old = process.env.FAKE_SITE_MODE;
  process.env.FAKE_SITE_MODE = 'blocked';
  try {
    const task = loadTask(makeTask('site.ouyasi'), ROOT, 'site.ouyasi');
    const { result, exitCode } = runTask(task, { apply: true, root: ROOT });
    assert.strictEqual(exitCode, 3);
    assert.strictEqual(result.status, 'blocked');
    assert.match(result.note, /需要人工登录/);
  } finally {
    if (old === undefined) delete process.env.FAKE_SITE_MODE; else process.env.FAKE_SITE_MODE = old;
  }
});

ok('media dry-run：参数带 --dry-run 与 --plan，结果 dry-run', () => {
  const task = loadTask(makeTask('media.order'), ROOT, 'media.order');
  const { result, exitCode } = runTask(task, { apply: false, root: ROOT });
  assert.strictEqual(exitCode, 0);
  assert.strictEqual(result.status, 'dry-run');
  assert.strictEqual(result.done, 0);
  assert.ok(result.underlying.args.includes('--dry-run'));
  assert.ok(result.underlying.args.includes('--plan'));
});

ok('media dry-run 预检失败：status failed / note 带原因', () => {
  const old = process.env.FAKE_MEDIA_MODE;
  process.env.FAKE_MEDIA_MODE = 'dryfail';
  try {
    const task = loadTask(makeTask('media.order'), ROOT, 'media.order');
    const { result, exitCode } = runTask(task, { apply: false, root: ROOT });
    assert.strictEqual(exitCode, 1);
    assert.strictEqual(result.status, 'failed');
    assert.match(result.note, /配额不足/);
  } finally {
    if (old === undefined) delete process.env.FAKE_MEDIA_MODE; else process.env.FAKE_MEDIA_MODE = old;
  }
});

ok('media apply：读 media_orders.json，done 2 / published 0 / 退 0', () => {
  const task = loadTask(makeTask('media.order'), ROOT, 'media.order');
  const { result, exitCode } = runTask(task, { apply: true, root: ROOT });
  assert.strictEqual(exitCode, 0);
  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.planned, 2);
  assert.strictEqual(result.done, 2);
  assert.strictEqual(result.published, 0);
  assert.ok(result.evidence.some((x) => x.includes('media_orders.json')));
});

ok('结果事件 JSONL 可回读，且每条有统一字段', () => {
  const file = path.join(ROOT, 'publish-pipeline', 'out', 'tasks', DATE, 'events.jsonl');
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length >= 6);
  for (const line of lines) {
    const e = JSON.parse(line);
    for (const k of ['schema', 'kind', 'date', 'enterprise', 'executor', 'channel', 'target', 'status', 'planned', 'done', 'published', 'evidence', 'generatedAt']) {
      assert.ok(Object.prototype.hasOwnProperty.call(e, k), `${e.kind} 缺字段 ${k}`);
    }
  }
});

ok('底层脚本缺失：ENV 错误，退 4 的判据', () => {
  const task = loadTask(makeTask('site.ouyasi'), ROOT, 'site.ouyasi');
  const moved = SITE_SCRIPT + '.bak';
  fs.renameSync(SITE_SCRIPT, moved);
  try {
    assert.throws(() => runTask(task, { apply: false, root: ROOT }), /底层脚本不存在/);
  } finally {
    fs.renameSync(moved, SITE_SCRIPT);
  }
});

ok('CLI 能走通 --root 夹具', () => {
  const taskFile = makeTask('site.ouyasi');
  const cli = path.join(__dirname, 'publish_task.js');
  const r1 = spawnSync(process.execPath, [cli, 'site.ouyasi', '--task', taskFile, '--root', ROOT, '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r1.status, 0, r1.stderr);
  assert.strictEqual(JSON.parse(r1.stdout).status, 'dry-run');
});

const ouyasiAlias = path.join(__dirname, '..', 'sites', 'ouyasi', 'run.js');
ok('sites/ouyasi 别名能走通 --root 夹具', () => {
  const taskFile = makeTask('site.ouyasi');
  const r2 = spawnSync(process.execPath, [ouyasiAlias, '--task', taskFile, '--root', ROOT, '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.strictEqual(JSON.parse(r2.stdout).kind, 'site.ouyasi');
}, fs.existsSync(ouyasiAlias) ? null
  : '公开快照未包含企业专属 sites/ouyasi/run.js；保留该别名契约，但不补造生产入口。');

console.log(`\n${fail ? 'FAIL' : 'PASS'}  publish-task 夹具：${pass} 通过 / ${skipped} 显式跳过 / ${fail} 失败`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 临时目录，忽略 */ }
process.exit(fail ? 1 : 0);