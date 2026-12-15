'use strict';

const fs = require('fs');
const path = require('path');
const { LOG_FILE_RE } = require('../source-defs');
const { sanitizeText } = require('../sanitize');

/**
 * 近期运行日志：只认 publish-pipeline/out/pipeline-YYYYMMDD.log，
 * 只读文件尾部 N 行；文件名必须通过白名单正则，绝不接受路径片段。
 */

const MAX_TAIL_BYTES = 512 * 1024;

function isValidLogName(name) {
  if (!name || typeof name !== 'string') return false;
  if (path.basename(name) !== name) return false;
  return LOG_FILE_RE.test(name);
}

function listLogFiles(outDir, limit = 30) {
  let names;
  try {
    names = fs.readdirSync(outDir);
  } catch {
    return [];
  }

  const files = [];
  for (const name of names) {
    if (!isValidLogName(name)) continue;
    try {
      const st = fs.statSync(path.join(outDir, name));
      if (!st.isFile()) continue;
      files.push({
        file: name,
        size: st.size,
        mtimeMs: st.mtimeMs,
        mtime: new Date(st.mtimeMs).toISOString()
      });
    } catch {
      // 并发轮转时跳过
    }
  }

  files.sort((a, b) => b.file.localeCompare(a.file));
  return files.slice(0, limit);
}

function readTailText(absPath, maxBytes) {
  const fd = fs.openSync(absPath, 'r');
  try {
    const st = fs.fstatSync(fd);
    const size = st.size;
    const readBytes = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(readBytes);
    if (readBytes > 0) {
      fs.readSync(fd, buffer, 0, readBytes, size - readBytes);
    }
    return {
      text: buffer.toString('utf8'),
      size,
      truncated: readBytes < size
    };
  } finally {
    fs.closeSync(fd);
  }
}

function readLogTail(outDir, fileName, limit = 200) {
  if (!isValidLogName(fileName)) {
    return { ok: false, error: '日志文件名不在白名单内' };
  }

  const baseDir = path.resolve(outDir);
  const absPath = path.resolve(baseDir, fileName);
  const relCheck = path.relative(baseDir, absPath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return { ok: false, error: '日志文件名不在白名单内' };
  }

  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return { ok: false, error: '不是普通文件' };
    const tail = readTailText(absPath, MAX_TAIL_BYTES);
    let lines = tail.text.split(/\r?\n/);
    if (tail.truncated && lines.length > 1) lines = lines.slice(1); // 丢掉被截断的首行
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const totalLines = lines.length;
    lines = lines.slice(-limit).map((line) => sanitizeText(line));
    return {
      ok: true,
      file: fileName,
      lines,
      totalLines,
      size: st.size,
      mtimeMs: st.mtimeMs,
      mtime: new Date(st.mtimeMs).toISOString(),
      truncated: tail.truncated || totalLines > lines.length
    };
  } catch (err) {
    return { ok: false, error: `读取失败: ${err.message}` };
  }
}

module.exports = {
  isValidLogName,
  listLogFiles,
  readLogTail
};
