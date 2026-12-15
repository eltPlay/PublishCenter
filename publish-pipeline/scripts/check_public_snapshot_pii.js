#!/usr/bin/env node
'use strict';
// check_public_snapshot_pii.js —— 公开快照的 PII/排除清单门禁（1214 建）
//
// 为什么要有：1214 盘点确认 3 个后台登录账号（用户名即手机号）散在 规范/、skill references、
//   geo_login.js 等 30+ 个文件里，历史 progress.json 还带过公众号会话 token。公开快照导出
//   另有一条任务线，不能靠人记「哪些目录别带」——把排除清单与 PII 判据做成脚本，导出后必跑。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\check_public_snapshot_pii.js --classify
//       统计受控 .md 的三级分类（必要业务信息 / 客户隐私 / 纯记录）与手机号形态命中；
//       这是分级统计的唯一现算入口，别手抄数字。
//   runtime\node\node.exe publish-pipeline\scripts\check_public_snapshot_pii.js --root <导出目录>
//       对导出目录做硬断言：①不得出现排除清单里的路径；②不得出现 3 个后台账号真值；
//       ③不得出现手机号形态（策略 allowPhones 里的测试夹具除外）。红了不传。
//   runtime\node\node.exe publish-pipeline\scripts\check_public_snapshot_pii.js --selftest
//       临时夹具自测：能红（假号/假账号/排除路径）也能绿。
//
// 不入库的真值：publish-pipeline/secrets/backend_accounts.json（.gitignore 覆盖）。
// 规则正本：publish-pipeline/references/public-snapshot-policy.json；
// 人读说明：publish-pipeline/references/public-snapshot-policy.md。
// 输出只打路径/计数，绝不打印真值。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const WS = path.resolve(__dirname, '..', '..');
const DEFAULT_POLICY = path.join(WS, 'publish-pipeline', 'references', 'public-snapshot-policy.json');
const DEFAULT_SECRETS = path.join(WS, 'publish-pipeline', 'secrets', 'backend_accounts.json');
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv']);
const MAX_TEXT_BYTES = 12 * 1024 * 1024;

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function has(name) { return process.argv.includes(name); }

function loadPolicy(file) {
  const raw = fs.readFileSync(file || DEFAULT_POLICY, 'utf8');
  const p = JSON.parse(raw);
  if (!p.classify || !Array.isArray(p.classify.record) || !Array.isArray(p.classify.customer)) {
    throw new Error('策略缺少 classify.record/customer 数组：' + file);
  }
  return p;
}

function loadSecretValues(file) {
  const f = file || DEFAULT_SECRETS;
  if (!fs.existsSync(f)) return { values: [], warning: '读不到本机账号真值文件（' + f + '），跳过账号真值断言（手机号形态仍会扫）' };
  const d = JSON.parse(fs.readFileSync(f, 'utf8'));
  const vals = [];
  for (const v of Object.values(d.accounts || {})) {
    if (v && v.username) vals.push(String(v.username));
  }
  return { values: vals, warning: '' };
}

function phoneRe(policy) {
  return new RegExp(policy.phoneRegex || '(?<!\\d)1[3-9]\\d{9}(?!\\d)', 'g');
}

function scanText(text, policy, secretValues) {
  const allowed = new Set(policy.allowPhones || []);
  const phones = (text.match(phoneRe(policy)) || []).filter((n) => !allowed.has(n));
  const secretHits = (secretValues || []).filter((v) => text.includes(v));
  return { phones: phones.length, secretHits: secretHits.length };
}

function isProbablyText(buf) {
  if (!buf || !buf.length) return true;
  if (buf.length > MAX_TEXT_BYTES) return false;
  return !buf.subarray(0, 2048).includes(0);
}

function readText(file) {
  const buf = fs.readFileSync(file);
  if (!isProbablyText(buf)) return null;
  return buf.toString('utf8');
}

function classifyPath(rel, policy) {
  const p = rel.replace(/\\/g, '/');
  for (const pref of policy.classify.record || []) {
    if (p === pref || p.startsWith(pref)) return 'record';
  }
  for (const pref of policy.classify.customer || []) {
    if (p === pref || p.startsWith(pref)) return 'customer';
  }
  return 'business';
}

function labelOf(kind) {
  return kind === 'business' ? '必要业务信息' : kind === 'customer' ? '客户隐私' : '纯记录';
}

function walk(dir, cb, relBase) {
  const base = relBase == null ? dir : relBase;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const abs = path.join(dir, e.name);
    const rel = path.relative(base, abs).split(path.sep).join('/');
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(abs, cb, base);
    } else if (e.isFile()) {
      cb(abs, rel);
    }
  }
}

function globToRe(pattern) {
  const p = pattern.replace(/\\/g, '/');
  const esc = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + esc);
}

function forbiddenHit(rel, policy) {
  const p = rel.replace(/\\/g, '/');
  const allow = policy.publicSnapshot && policy.publicSnapshot.allowRuntime || [];
  if (allow.some((a) => p === a || p.startsWith(a))) return null;
  for (const pat of (policy.publicSnapshot && policy.publicSnapshot.forbiddenAlways) || []) {
    if (globToRe(pat).test(p)) return pat;
  }
  return null;
}

function listTrackedMarkdown() {
  const out = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '*.md'], { cwd: WS, encoding: 'utf8' });
  return out.split(/\r?\n/).filter(Boolean).sort();
}

function cmdClassify(policy) {
  const { values } = loadSecretValues(arg('--secrets'));
  const files = listTrackedMarkdown();
  const stats = {
    business: { files: 0, phoneFiles: 0, phoneHits: 0, secretFiles: 0, examples: [] },
    customer: { files: 0, phoneFiles: 0, phoneHits: 0, secretFiles: 0, examples: [] },
    record: { files: 0, phoneFiles: 0, phoneHits: 0, secretFiles: 0, examples: [] },
  };
  for (const rel of files) {
    const abs = path.join(WS, rel);
    let text;
    try { text = readText(abs); } catch (e) { continue; }
    if (text == null) continue;
    const kind = classifyPath(rel, policy);
    const s = scanText(text, policy, values);
    const st = stats[kind];
    st.files += 1;
    if (s.phones) { st.phoneFiles += 1; st.phoneHits += s.phones; if (st.examples.length < 20) st.examples.push(rel); }
    if (s.secretHits) st.secretFiles += 1;
  }
  for (const kind of ['business', 'customer', 'record']) {
    const st = stats[kind];
    console.log(`${labelOf(kind)}：${st.files} 个 md；含手机号形态 ${st.phoneFiles} 个（${st.phoneHits} 处）；含后台账号真值 ${st.secretFiles} 个`);
    for (const e of st.examples) console.log('  - ' + e);
  }
  const total = stats.business.files + stats.customer.files + stats.record.files;
  console.log(`合计：${total} 个受控 md（手机号形态已排除策略 allowPhones；分类规则见 public-snapshot-policy.json）`);
}

function cmdRoot(rootArg, policy) {
  const root = path.resolve(rootArg);
  if (!fs.existsSync(root)) throw new Error('导出目录不存在：' + root);
  const { values, warning } = loadSecretValues(arg('--secrets'));
  if (warning) console.error('⚠ ' + warning);
  let files = 0;
  const forbidden = [];
  const findings = [];
  walk(root, (abs, rel) => {
    const fh = forbiddenHit(rel, policy);
    if (fh) { forbidden.push({ rel, rule: fh }); return; }
    let text;
    try { text = readText(abs); } catch (e) { return; }
    if (text == null) return;
    files += 1;
    const s = scanText(text, policy, values);
    if (s.phones || s.secretHits) findings.push({ rel, phones: s.phones, secretHits: s.secretHits });
  });
  if (forbidden.length) {
    console.error(`✗ 导出物含排除清单路径 ${forbidden.length} 个：`);
    for (const x of forbidden.slice(0, 30)) console.error(`  - ${x.rel}  （规则 ${x.rule}）`);
  }
  if (findings.length) {
    console.error(`✗ 导出物含 PII/账号真值 ${findings.length} 个文件：`);
    for (const x of findings.slice(0, 30)) console.error(`  - ${x.rel}  （手机号 ${x.phones} 处，账号真值 ${x.secretHits} 处）`);
  }
  if (!forbidden.length && !findings.length) {
    console.log(`✅ 导出物干净：扫了 ${files} 个文本文件，排除清单 0 命中、手机号形态 0 命中、账号真值 0 命中。`);
    return 0;
  }
  return 1;
}

function selftest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-pii-selftest-'));
  const FAKE_SECRET = 'acct-' + 'selftest-' + '0001';   // 非手机号形态，专测「账号真值」分支
  const FAKE_PHONE = '137' + '0000' + '0002';           // 拼接，避免本脚本自身出现连续 11 位
  let fail = 0;
  const check = (label, cond) => { console.log((cond ? '  [OK] ' : '  [XX] ') + label); if (!cond) fail += 1; };
  try {
    fs.mkdirSync(path.join(dir, '产物库'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'clean.md'), '# clean\n没有号码\n');
    fs.writeFileSync(path.join(dir, 'leak.md'), '联系 ' + FAKE_PHONE + '\n账号 ' + FAKE_SECRET + '\n');
    fs.writeFileSync(path.join(dir, '产物库', 'forbidden.md'), '本目录默认不进公开快照\n');
    const secrets = path.join(dir, 'secrets.json');
    fs.writeFileSync(secrets, JSON.stringify({ accounts: { x: { username: FAKE_SECRET } } }));
    const policy = loadPolicy();
    const { values } = loadSecretValues(secrets);
    const clean = readText(path.join(dir, 'clean.md'));
    const leak = readText(path.join(dir, 'leak.md'));
    check('干净文件不报手机号', scanText(clean, policy, values).phones === 0);
    check('假手机号能红', scanText(leak, policy, values).phones === 1);
    check('假账号真值能红', scanText(leak, policy, values).secretHits === 1);
    check('排除清单能命中', forbiddenHit('产物库/forbidden.md', policy) !== null);
    check('runtime 例外不命中', forbiddenHit('runtime/selfcheck.js', policy) === null);
    const rc = cmdRoot(dir, policy);
    check('导出目录综合判红', rc === 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(fail ? `SELFTEST FAIL ${fail}` : 'SELFTEST PASS');
  return fail ? 1 : 0;
}

function main() {
  const policy = loadPolicy(arg('--policy'));
  if (has('--selftest')) return selftest();
  if (has('--classify')) { cmdClassify(policy); return 0; }
  if (has('--root')) return cmdRoot(arg('--root'), policy);
  console.error('用法：--classify | --root <导出目录> | --selftest  [--policy <json>] [--secrets <json>]');
  return 2;
}

try {
  process.exitCode = main();
} catch (e) {
  console.error('check_public_snapshot_pii: ' + (e && e.message ? e.message : e));
  process.exitCode = 2;
}
