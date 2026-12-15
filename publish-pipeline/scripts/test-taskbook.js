'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const tool = path.join(__dirname, 'taskbook.js');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskbook-'));
let pass = 0;
const lines = [
  '# 总任务书',
  '',
  '前言行。',
  '',
  '## 阶段一：预检',
  '- alpha 预检项',
  '',
  '### 子步一：取数',
  ...Array.from({ length: 30 }, (_, i) => `- 数据项 ${i} 这一行用来把段落撑过截断阈值`),
  '',
  '## 阶段二：发布',
  '- gamma',
  '',
  '## 附录：阶段说明',
  '- delta TAIL-END',
  '',
];
const book = path.join(temp, 'book.md');
const bookCrlf = path.join(temp, 'book-crlf.md');
fs.writeFileSync(book, lines.join('\n'));
fs.writeFileSync(bookCrlf, lines.join('\n').replace(/\n/g, '\r\n'));
function tb(args) {
  const r = spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', timeout: 15000 });
  assert.ifError(r.error);
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function check(name, fn) { fn(); pass++; console.log('PASS ' + name); }

check('list reports every heading with level and byte size', () => {
  const r = tb(['--file', book, '--list', '--json']);
  assert.equal(r.code, 0, r.err);
  const data = JSON.parse(r.out);
  assert.deepEqual(data.sections.map((s) => s.level), [1, 2, 3, 2, 2]);
  assert.deepEqual(data.sections.map((s) => s.title), ['总任务书', '阶段一：预检', '子步一：取数', '阶段二：发布', '附录：阶段说明']);
  for (const section of data.sections) assert(section.bytes > 0);
  assert.equal(data.sections[0].bytes, Buffer.byteLength(lines.join('\n')));
});
check('list text form is one line per heading', () => {
  const r = tb(['--file', book, '--list']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim().split('\n').length, 5);
});
check('stage slice includes its own subsections and stops at the next peer', () => {
  const r = tb(['--file', book, '--stage', '阶段一']);
  assert.equal(r.code, 0, r.err);
  assert(r.out.startsWith('## 阶段一：预检\n'));
  assert(r.out.includes('### 子步一：取数'));
  assert(r.out.includes('数据项 29'));
  assert(!r.out.includes('## 阶段二'));
  assert(!r.out.includes('TAIL-END'));
});
check('nested stage excludes its parents', () => {
  const r = tb(['--file', book, '--stage', '子步一']);
  assert.equal(r.code, 0, r.err);
  assert(r.out.startsWith('### 子步一：取数\n'));
  assert(!r.out.includes('## 阶段一'));
});
check('exact slice boundaries are deterministic', () => {
  const r = tb(['--file', book, '--stage', '阶段二']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '## 阶段二：发布\n- gamma\n\n');
});
check('ambiguous stage lists candidates and fails closed', () => {
  const r = tb(['--file', book, '--stage', '阶段']);
  assert.equal(r.code, 3);
  assert.match(r.err, /matches 3 sections/);
  assert.match(r.err, /阶段一：预检/);
  assert.match(r.err, /附录：阶段说明/);
  assert.equal(r.out, '');
});
check('unknown stage fails closed with a hint', () => {
  const r = tb(['--file', book, '--stage', '不存在的阶段']);
  assert.equal(r.code, 2);
  assert.match(r.err, /No section title contains/);
});
check('oversized stage truncates on a line boundary and says so', () => {
  const r = tb(['--file', book, '--stage', '子步一', '--max-bytes', '200']);
  assert.equal(r.code, 4);
  assert.match(r.out, /\[taskbook\] truncated at \d+ of \d+ bytes/);
  assert(r.out.includes('数据项 0'));
  assert(!r.out.includes('数据项 29'));
  assert(Buffer.byteLength(r.out, 'utf8') < 400);
});
check('json stage form carries the same slice and flags', () => {
  const r = tb(['--file', book, '--stage', '阶段二', '--json']);
  assert.equal(r.code, 0, r.err);
  const data = JSON.parse(r.out);
  assert.equal(data.title, '阶段二：发布'); assert.equal(data.level, 2);
  assert.equal(data.truncated, false); assert.equal(data.text, '## 阶段二：发布\n- gamma\n\n');
});
check('CRLF task books keep their line endings', () => {
  const r = tb(['--file', bookCrlf, '--stage', '阶段二']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '## 阶段二：发布\r\n- gamma\r\n\r\n');
});
check('usage errors fail closed', () => {
  assert.equal(tb([]).code, 2);
  assert.equal(tb(['--file', book]).code, 2);
  assert.equal(tb(['--file', book, '--list', '--stage', 'x']).code, 2);
  assert.equal(tb(['--file', book, '--list', '--bogus']).code, 2);
  assert.equal(tb(['--file', path.join(temp, 'missing.md'), '--list']).code, 2);
});
console.log(`taskbook: ${pass}/${pass} passed; fixture only`);
fs.rmSync(temp, { recursive: true, force: true });
