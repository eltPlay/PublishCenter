#!/usr/bin/env node
'use strict';
/** test-backend-batch-alias.js —— 载荷目录别名 + 证据补全回归（1126）
 * 覆盖：企业全名/简名目录不匹配导致 ledger 台账 imageEvidence:missing 的坑。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const SKILL = path.resolve(__dirname, '..', '..', '.workbuddy', 'skills', 'geo-article-publish', 'scripts');
const ALIAS = require(path.join(SKILL, 'backend_batch_alias.js'));

let pass = 0, fail = 0;
function T(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' | ' + JSON.stringify(extra) : '')); }
}

function mkTmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'alias-test-'));
  fs.mkdirSync(path.join(d, '临时文件', '_backend_batch'), { recursive: true });
  fs.mkdirSync(path.join(d, '临时文件', '_backend_batch_示例企业F'), { recursive: true });
  fs.mkdirSync(path.join(d, '产物库', '文档', '配图发布结果'), { recursive: true });
  return d;
}

// ① 别名解析：全名不存在时回退简名 + 通用目录
{
  const d = mkTmp();
  const dirs = ALIAS.batchDirs(d, '示例企业F');
  T('别名：通用目录恒在', dirs.some((x) => x.endsWith('_backend_batch')), dirs);
  T('别名：简名目录被找到', dirs.some((x) => x.endsWith('_backend_batch_示例企业F')), dirs);
  T('别名：全名目录不存在不返回', !dirs.some((x) => x.endsWith('_backend_batch_示例企业F')), dirs);
  T('别名：顺序 简名→通用（企业后读覆盖的倒序前提）',
    dirs.indexOf(path.join(d, '临时文件', '_backend_batch_示例企业F')) < dirs.indexOf(path.join(d, '临时文件', '_backend_batch')), dirs);
}

// ② 补全脚本：企业简名目录里的 batch 能补到台账
{
  const d = mkTmp();
  const payload = [{
    index: 1, backendId: 999, title: '测试稿一',
    images: ['b01-1.jpg'], sourceImages: ['安全套/oy-tao-05.jpg'],
    imageEvidence: [{ source: '安全套/oy-tao-05.jpg', copied: 'b01-1.jpg', sha256: 'abc', dhash: 'def' }],
  }];
  fs.writeFileSync(path.join(d, '临时文件', '_backend_batch_示例企业F', 'batch01.json'), JSON.stringify(payload));
  const led = path.join(d, '产物库', '文档', '配图发布结果', '示例企业F-202611.jsonl');
  const row = { eventId: '1|已受理|', date: '2026-11-25', enterprise: '示例企业F', title: '测试稿一',
    taskId: 1, status: '已受理', images: [], imageEvidence: 'missing', attribution: 'pending' };
  fs.writeFileSync(led, JSON.stringify(row) + '\n');

  const script = path.join(SKILL, 'repair_image_evidence.js');
  const node = process.execPath;
  const dry = execFileSync(node, [script, '示例企业F', '--date', '2026-11-25', '--dry-run', '--root', d], { encoding: 'utf8' });
  T('补全 dry-run：声称补 1 单', /补全 1/.test(dry), dry.slice(-200));
  const before = JSON.parse(fs.readFileSync(led, 'utf8').trim());
  T('补全 dry-run：不写盘', before.imageEvidence === 'missing', before);

  const real = execFileSync(node, [script, '示例企业F', '--date', '2026-11-25', '--root', d], { encoding: 'utf8' });
  T('补全正式：声称补 1 单', /补全 1/.test(real), real.slice(-200));
  const after = JSON.parse(fs.readFileSync(led, 'utf8').trim());
  T('补全正式：imageEvidence=present', after.imageEvidence === 'present', after.imageEvidence);
  T('补全正式：原图来源正确', after.images && after.images[0].source === '安全套/oy-tao-05.jpg', after.images);
  T('补全正式：sha256 保留', after.images[0].sha256 === 'abc', after.images[0]);
  T('补全正式：articleId 回填', after.articleId === 999, after.articleId);

  // 幂等：再跑一次不应重复补
  const again = execFileSync(node, [script, '示例企业F', '--date', '2026-11-25', '--root', d], { encoding: 'utf8' });
  T('补全幂等：第二次补 0', /补全 0/.test(again), again.slice(-200));
}

// ③ 负例：目录不存在时不猜、不串企业
{
  const d = mkTmp();
  const dirs = ALIAS.batchDirs(d, '不存在的企业_X');
  T('负例：未知企业只返回通用目录', dirs.length === 1 && dirs[0].endsWith('_backend_batch'), dirs);
}

console.log(`\n载荷目录别名/证据补全回归：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
