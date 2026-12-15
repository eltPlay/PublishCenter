// 正反双向测试 check_rule_integrity.js：绿灯必须能变红，否则它只是个装饰
// 三个沙盒副本：①原样（应绿）②注入一条「孤立行」（应红）③删掉一条必备规则（应红）
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// 0922 M0：原来写死工作空间根 —— 副本里会拿**老空间**的 AGENTS.md 做沙盒（测的不是本副本的规则）
const WS = require('../lib/wsroot').WS_ROOT;
const NODE = path.join(WS, 'runtime', 'node', 'node.exe');
const TOOL = path.join(WS, 'publish-pipeline', 'scripts', 'check_rule_integrity.js');
const SRC = path.join(WS, 'AGENTS.md');
const TMP = path.join(WS, '临时文件');

const original = fs.readFileSync(SRC, 'utf8');
const cases = [];

// ① 原样副本 —— 预期绿
const okFile = path.join(TMP, '_ri_ok.md');
fs.writeFileSync(okFile, original, 'utf8');
cases.push({ name: '原样副本', file: okFile, rules: 'agents', expect: 0 });

// ② 孤立行（复现 #1/#2 的症状：一条规则被截断，剩余部分成了以「：」开头的行）
const orphanFile = path.join(TMP, '_ri_orphan.md');
const L = original.split('\n');
const anchor = L.findIndex((l) => l.includes('定论必须带证据'));
L.splice(anchor + 1, 0, '：这是一条被 Edit 截断后残留的孤立行（模拟事故 ①②）');
fs.writeFileSync(orphanFile, L.join('\n'), 'utf8');
cases.push({ name: '注入孤立行', file: orphanFile, rules: 'agents', expect: 1 });

// ③ 整条规则被删（复现 #3 的症状：new_string 忘了回写原行）
const delFile = path.join(TMP, '_ri_deleted.md');
fs.writeFileSync(delFile, original.replace(/- 定论必须带证据[^\n]*\n/, ''), 'utf8');
cases.push({ name: '删掉一条必备规则', file: delFile, rules: 'agents', expect: 1 });

// 1102 F3：规范册原来 rules:null —— 12 本只查畸形行，而**整节被吃掉不留畸形行**，
// 于是「14 个受检文件、问题 0 处、exit 0」看着全绿、其实 12/14 什么都没验。四例钉住修好之后的样子：
//   ④ 册子原样副本 → 绿（别把正常册子判红）
//   ⑤ 整节删掉（标题+正文一起）→ 红（畸形行检查看不见这一种）
//   ⑥ 未配规则清单 → 红（「未配」从提示升为问题）
//   ⑦ 新册还没登记锚点（清单名不存在）→ 红（fail-closed，不再静默只查畸形行）
const SPEC_NAME = '发布管线运维.md';
const SPEC_KEY = 'spec:' + SPEC_NAME;
const specText = fs.readFileSync(path.join(WS, '规范', SPEC_NAME), 'utf8');
const specOk = path.join(TMP, '_ri_spec_ok.md');
fs.writeFileSync(specOk, specText, 'utf8');
cases.push({ name: '册子原样副本（不该判红）', file: specOk, rules: SPEC_KEY, expect: 0 });

// 按行删掉一整节：从它那一行到下一个 `## ` 之前
const specLines = specText.split('\n');
const at = specLines.findIndex((l) => l.indexOf('## ⚠ 回填/台账的三处') === 0);
const nextHead = specLines.findIndex((l, i) => i > at && /^## /.test(l));
if (at < 0) throw new Error('沙盒造不出来：找不到「## ⚠ 回填/台账的三处」——锚点先漂了');
const specCut = specLines.slice(0, at).concat(specLines.slice(nextHead < 0 ? specLines.length : nextHead)).join('\n');
const specDel = path.join(TMP, '_ri_spec_del.md');
fs.writeFileSync(specDel, specCut, 'utf8');
cases.push({ name: '册子整节被吃掉（标题+正文）', file: specDel, rules: SPEC_KEY, expect: 1, expectText: '缺小节' });

const specNoList = path.join(TMP, '_ri_spec_nolist.md');
fs.writeFileSync(specNoList, specText, 'utf8');
cases.push({ name: '册子未配规则清单', file: specNoList, rules: null, expect: 1, expectText: '未配规则清单' });
cases.push({ name: '册子配了不存在的清单名', file: specNoList, rules: 'spec:没这本册子.md', expect: 1, expectText: '规则清单名' });

let pass = 0;
for (const c of cases) {
  const args = [TOOL, '--file', c.file, '--label', '沙盒:' + c.name];
  if (c.rules) args.push('--rules', c.rules);
  const r = spawnSync(NODE, args, { encoding: 'utf8' });
  const got = r.status;
  const textOk = !c.expectText || (r.stdout || '').includes(c.expectText);
  const ok = got === c.expect && textOk;
  if (ok) pass++;
  console.log(`${ok ? '✅' : '❌'} ${c.name}：预期退出码 ${c.expect}${c.expectText ? ' 且文案含「' + c.expectText + '」' : ''}，实际 ${got}`);
  if (!ok) console.log((r.stdout || '').split('\n').slice(0, 10).join('\n'));
}
// 清理沙盒副本
for (const c of cases) { try { fs.unlinkSync(c.file); } catch {} }
console.log(`\n结果：${pass}/${cases.length} 通过` + (pass === cases.length ? '（正反双向验证成立）' : '（脚本检测能力不成立，别信它的绿灯）'));
process.exit(pass === cases.length ? 0 : 1);
