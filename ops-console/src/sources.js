'use strict';

const fs = require('fs');
const { sourceAbsPath } = require('./source-defs');

/**
 * 只读 JSON 读取 + 按 mtime/size 的进程内缓存。
 * 永不写文件；解析失败返回错误对象，由 API 层原样标注到数据源健康里。
 */
const cache = new Map();

function statFile(absPath) {
  try {
    const st = fs.statSync(absPath);
    return {
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs
    };
  } catch {
    return { exists: false, size: 0, mtimeMs: 0 };
  }
}

function loadJson(root, rel) {
  let absPath;
  try {
    absPath = sourceAbsPath(root, rel);
  } catch (err) {
    return {
      ok: false,
      exists: false,
      size: 0,
      mtimeMs: 0,
      data: null,
      error: err.message
    };
  }

  const st = statFile(absPath);
  if (!st.exists) {
    return {
      ok: false,
      exists: false,
      size: 0,
      mtimeMs: 0,
      data: null,
      error: '文件不存在'
    };
  }

  const cached = cache.get(absPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.result;
  }

  let result;
  try {
    const raw = fs.readFileSync(absPath, 'utf8');
    result = {
      ok: true,
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      data: JSON.parse(raw),
      error: null
    };
  } catch (err) {
    result = {
      ok: false,
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      data: null,
      error: `解析失败: ${err.message}`
    };
  }

  cache.set(absPath, { mtimeMs: st.mtimeMs, size: st.size, result });
  return result;
}

function clearCache() {
  cache.clear();
}

module.exports = {
  loadJson,
  statFile,
  clearCache
};
