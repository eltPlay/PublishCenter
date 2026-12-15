// check_credential_exclusions.js —— 凭据件外发排除一致性门禁（1118，selfcheck「1az」）
//
// 起因：快易播口令录入当天审计发现，.gitignore 挡得住 git，挡不住「走盘」的外发通道——
//   ① make_full_package.py 的 SKIP_FILES；② verify_full_package.py 的 FORBIDDEN。
//   两处名单各自手写，新增凭据件只改 .gitignore 就会静默漏排（本次 kuaiyibo/sq_accounts/ouyasi_site_account 全漏）。
// 1208：geo-1008 热修车道退役（配图三类不再发到客户机），build_geo_hotfix.py 已归档
//   ⇒ 它不再是第三处判定面；本门只看整体包的两条通道。
// 判据：.gitignore 里 references/ 下凡 *account*.json 的凭据件，必须同时被两处覆盖：
//   SKIP_FILES 与 FORBIDDEN 逐路径点名。
// 另逐件跑 git check-ignore 复核忽略仍在位（.gitignore 被改坏也要红）。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\check_credential_exclusions.js [--selftest]
// 退出码：0 一致；1 有漏排/忽略失效；2 没验成（文件读不到/git 不可用，fail-closed）
// --selftest：拿真实文本做变异夹具，逐条证明「漏一处就能红」，不触网、不动盘上清单。

'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const WS = path.resolve(__dirname, '..', '..');
const REF_PREFIX = '.workbuddy/skills/geo-article-publish/references/';
const FILES = {
  gitignore: path.join(WS, '.gitignore'),
  make: path.join(WS, 'publish-pipeline', 'scripts', 'make_full_package.py'),
  verify: path.join(WS, 'publish-pipeline', 'scripts', 'verify_full_package.py'),
};

function credentialPathsFromGitignore(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('#') || !t) continue;
    if (t.startsWith(REF_PREFIX) && /account/i.test(t) && t.endsWith('.json')) out.push(t);
  }
  return out;
}

function blockBody(text, name, open, close) {
  // 先剥整行注释：SKIP_FILES 的注释里有「返回 {}」这类字样，会把非贪婪块匹配截断（1118 自测实测）
  const noComments = text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
  const re = new RegExp(name + '\\s*=\\s*\\' + open + '([\\s\\S]*?)\\' + close);
  const m = noComments.match(re);
  return m ? m[1] : null;
}

function quotedStrings(body) {
  const out = [];
  const re = /['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(body))) out.push(m[1]);
  return out;
}

// 纯函数：四份文本进，问题清单出。selftest 与实跑共用，别各写一份判据。
function evaluate(texts) {
  const problems = [];
  const creds = credentialPathsFromGitignore(texts.gitignore);
  if (!creds.length) {
    problems.push('.gitignore 里没解析到任何 references/ 凭据件（*account*.json）——解析失效或清单被清空，先查门禁自身');
    return { creds, problems };
  }
  const skipBody = blockBody(texts.make, 'SKIP_FILES', '{', '}');
  const forbBody = blockBody(texts.verify, 'FORBIDDEN', '[', ']');
  if (skipBody == null) problems.push('make_full_package.py 解析不到 SKIP_FILES 块');
  if (forbBody == null) problems.push('verify_full_package.py 解析不到 FORBIDDEN 块');
  const skip = new Set(skipBody == null ? [] : quotedStrings(skipBody));
  const forb = new Set(forbBody == null ? [] : quotedStrings(forbBody));
  for (const rel of creds) {
    if (!skip.has(rel)) problems.push('整体包漏排：' + rel + ' 不在 make_full_package.py SKIP_FILES');
    if (!forb.has(rel)) problems.push('包复检漏排：' + rel + ' 不在 verify_full_package.py FORBIDDEN');
  }
  return { creds, problems };
}

function readTexts() {
  const texts = {};
  for (const [k, p] of Object.entries(FILES)) {
    try { texts[k] = fs.readFileSync(p, 'utf8'); }
    catch (e) { console.error('✗ 读不到 ' + p + '：' + e.message.slice(0, 100)); process.exit(2); }
  }
  return texts;
}

function selftest() {
  const texts = readTexts();
  let pass = 0, fail = 0;
  const check = (name, cond) => {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; console.log('  ✗ ' + name); }
  };
  const base = evaluate(texts);
  check('基线（现盘三份文本）一致', base.problems.length === 0);
  if (base.problems.length) base.problems.forEach((p) => console.log('    基线问题: ' + p));
  check('基线解析到 ≥4 份凭据件（geo/sq/example_f/kuaiyibo）', base.creds.length >= 4);

  const dropLine = (t, needle) => t.split(/\r?\n/).filter((l) => !l.includes(needle)).join('\n');
  const mutSkip = { ...texts, make: dropLine(texts.make, 'kuaiyibo_account.json') };
  check('SKIP_FILES 摘掉 kuaiyibo 能红', evaluate(mutSkip).problems.some((p) => p.includes('整体包漏排') && p.includes('kuaiyibo')));
  const mutForb = { ...texts, verify: dropLine(texts.verify, 'kuaiyibo_account.json') };
  check('FORBIDDEN 摘掉 kuaiyibo 能红', evaluate(mutForb).problems.some((p) => p.includes('包复检漏排') && p.includes('kuaiyibo')));
  const mutNew = { ...texts, gitignore: texts.gitignore + '\n' + REF_PREFIX + 'future_account.json\n' };
  const newProblems = evaluate(mutNew).problems.filter((p) => p.includes('future_account'));
  check('新增凭据件只进 .gitignore ⇒ 两条通道全红（1118 事故形态）', newProblems.length === 2);
  const mutEmpty = { ...texts, gitignore: '# 清空\n' };
  check('gitignore 解析不到凭据件时 fail-closed 报红', evaluate(mutEmpty).problems.length > 0);

  console.log('selftest: ' + pass + ' 过 / ' + fail + ' 红');
  process.exit(fail ? 1 : 0);
}

function main() {
  if (process.argv.includes('--selftest')) return selftest();
  const texts = readTexts();
  const { creds, problems } = evaluate(texts);
  // 忽略在位复核：.gitignore 被改坏（规则删了/路径漂了）也要红；git 不可用＝没验成，退 2
  const gv = cp.spawnSync('git', ['--version'], { encoding: 'utf8' });
  if (gv.error || gv.status !== 0) { console.error('✗ git 不可用，忽略在位复核没验成（fail-closed）'); process.exit(2); }
  for (const rel of creds) {
    const r = cp.spawnSync('git', ['-C', WS, 'check-ignore', '-q', '--', rel], { encoding: 'utf8' });
    if (r.error || r.status !== 0) problems.push('git 忽略失效：' + rel + '（check-ignore 退 ' + (r.status == null ? 'err' : r.status) + '）');
  }
  for (const p of problems) console.log('  ✗ ' + p);
  if (problems.length) {
    console.log('凭据外发排除一致性：红 ' + problems.length + ' 处（凭据件 ' + creds.length + ' 份）');
    process.exit(1);
  }
  console.log('凭据外发排除一致性：' + creds.length + ' 份凭据件 × 两处外发通道全覆盖，git 忽略在位');
  process.exit(0);
}

main();