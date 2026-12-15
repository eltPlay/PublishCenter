'use strict';

const path = require('path');

/**
 * 只读白名单：状态台只认这些固定相对路径与固定日志文件名模式。
 * 任何用户输入都不能拼进这里以外的文件系统路径。
 */
const JSON_SOURCES = [
  {
    id: 'progress',
    label: '发布进度',
    file: 'publish-pipeline/progress.json',
    required: true
  },
  {
    id: 'daily-main',
    label: '日运行台账（主）',
    file: 'publish-pipeline/daily-run-log.json',
    required: true
  },
  {
    id: 'daily-night',
    label: '日运行台账（夜班）',
    file: 'publish-pipeline/daily-run-log-night.json',
    required: false
  },
  {
    id: 'daily-example_b',
    label: '日运行台账（示例企业B独立）',
    file: 'publish-pipeline/daily-run-log-example_b-standalone.json',
    required: false
  },
  {
    id: 'daily-example_e',
    label: '日运行台账（示例企业E自媒体）',
    file: 'publish-pipeline/daily-run-log-example_e-selfmedia.json',
    required: false
  },
  {
    id: 'shadow-ledger',
    label: '影子对账账本',
    file: 'publish-pipeline/out/daily-runner/shadow-ledger.json',
    required: false
  },
  {
    id: 'example_b-batch-ledger',
    label: '示例企业B批次台账',
    file: 'publish-pipeline/example_b-batch-ledger.json',
    required: false
  }
];

const QUOTA_SOURCES = [
  {
    id: 'quota-example_a-shunqi',
    label: '示例企业A顺企日目标',
    file: 'publish-pipeline/cron/example_a-shunqi-daily-target.json',
    required: false
  },
  {
    id: 'quota-example_c-shunqi',
    label: '示例企业C顺企日目标',
    file: 'publish-pipeline/cron/example_c-shunqi-daily-target.json',
    required: false
  },
  {
    id: 'quota-example_d-shunqi',
    label: '示例企业D顺企日目标',
    file: 'publish-pipeline/cron/example_d-shunqi-daily-target.json',
    required: false
  },
  {
    id: 'quota-example_e-shunqi',
    label: '示例企业E顺企日目标',
    file: 'publish-pipeline/cron/example_e-shunqi-daily-target.json',
    required: false
  },
  {
    id: 'quota-example_b-media',
    label: '示例企业B官媒日目标',
    file: 'publish-pipeline/cron/example_b-daily-target.json',
    required: false
  },
  {
    id: 'quota-example_e-selfmedia',
    label: '示例企业E自媒体年度计划',
    file: 'publish-pipeline/cron/example_e-selfmedia-plan.json',
    required: false
  }
];

const ALL_JSON_SOURCES = [...JSON_SOURCES, ...QUOTA_SOURCES];

const LOG_DIR = 'publish-pipeline/out';
const LOG_FILE_RE = /^pipeline-\d{8}\.log$/;

function sourceAbsPath(root, rel) {
  const base = path.resolve(root);
  const abs = path.resolve(base, rel);
  const relCheck = path.relative(base, abs);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`路径越界: ${rel}`);
  }
  return abs;
}

function logDirAbs(root) {
  return sourceAbsPath(root, LOG_DIR);
}

module.exports = {
  JSON_SOURCES,
  QUOTA_SOURCES,
  ALL_JSON_SOURCES,
  LOG_DIR,
  LOG_FILE_RE,
  sourceAbsPath,
  logDirAbs
};
