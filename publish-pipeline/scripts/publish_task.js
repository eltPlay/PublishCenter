#!/usr/bin/env node
'use strict';
/**
 * publish_task.js —— 统一发布任务入口（Phase 2，1211）
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\publish_task.js site.ouyasi --task <任务.json> [--apply]
 *   runtime\node\node.exe publish-pipeline\scripts\publish_task.js media.order --task <任务.json> [--apply]
 *   ... --input <载荷> --enterprise <企业> [--date YYYY-MM-DD] [--planned N] [--apply]
 *
 * 默认 dry-run；--apply 才去掉底层脚本的 --dry-run。
 * 底层脚本：site.ouyasi → 工具脚本/example_f_site_publish.js
 *           media.order → .workbuddy/skills/geo-article-publish/scripts/media_batch_publish.js
 *
 * 退码：0=完成或 dry-run；1=部分失败/失败；2=用法或任务 JSON 错；3=需人工登录/租户不符；4=环境缺脚本。
 */
const path = require('path');
const { loadTask, taskFromArgs, runTask } = require(path.join(__dirname, '..', 'lib', 'publish-task'));

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') o.apply = true;
    else if (a === '--json') o.json = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a.startsWith('--')) {
      const k = a.slice(2);
      const n = argv[i + 1];
      if (n === undefined || n.startsWith('--')) o[k] = true;
      else { o[k] = n; i++; }
    } else o._.push(a);
  }
  return o;
}

function usage() {
  console.log([
    '用法：',
    '  node publish-pipeline\\scripts\\publish_task.js site.ouyasi --task <任务.json> [--apply] [--json]',
    '  node publish-pipeline\\scripts\\publish_task.js media.order --task <任务.json> [--apply] [--json]',
    '  ... --input <载荷> --enterprise <企业> [--date YYYY-MM-DD] [--planned N]',
    '',
    '默认 dry-run；--apply 才真发/真建单。',
  ].join('\n'));
}

async function main(argv) {
  const o = parseArgs(argv);
  const kind = o._[0];
  if (o.help || !kind) { usage(); return o.help ? 0 : 2; }
  const root = o.root ? path.resolve(o.root) : DEFAULT_ROOT;
  try {
    const task = o.task
      ? loadTask(path.resolve(o.task), root, kind)
      : taskFromArgs(kind, o, root);
    const { result, exitCode, files } = runTask(task, { apply: !!o.apply, root });
    if (o.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`PUBLISH-TASK ${result.kind} ${result.date} ${result.enterprise}`);
      console.log(`  ${result.status}${result.dryRun ? '（dry-run）' : ''} · 计划 ${result.planned == null ? '—' : result.planned} / 完成 ${result.done == null ? '—' : result.done} / 已发 ${result.published == null ? '—' : result.published}`);
      console.log('  ' + result.note);
      console.log('  结果：' + files.jsonFile);
      console.log('  日志：' + files.logFile);
    }
    return exitCode;
  } catch (e) {
    const code = e && e.code === 'ENV' ? 4 : 2;
    console.error('PUBLISH-TASK-ERROR ' + (e && e.message ? e.message : e));
    return code;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
    console.error('PUBLISH-TASK-ERROR ' + (e && e.stack ? e.stack : e));
    process.exitCode = 2;
  });
}

module.exports = { main, parseArgs };