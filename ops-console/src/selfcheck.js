'use strict';

const { JSON_SOURCES, QUOTA_SOURCES, LOG_DIR, sourceAbsPath } = require('./source-defs');
const { loadJson } = require('./sources');
const { listLogFiles } = require('./parsers/logs');
const { scanDashboards } = require('./parsers/dashboards');
const { probeAuthManager } = require('./auth-manager');

/**
 * 启动自检 = 数据源存在性 + JSON 可解析 + 条数摘要 + 9876 可达性（信息项）。
 * 只读：只 stat/read，不创建、不修复、不写任何东西。
 */

function countFor(id, data) {
  if (id === 'progress') {
    return data && typeof data === 'object' && !Array.isArray(data)
      ? Object.keys(data).length
      : 0;
  }
  if (id.startsWith('daily-')) {
    return data && Array.isArray(data.runs) ? data.runs.length : 0;
  }
  if (id === 'shadow-ledger') {
    return data && Array.isArray(data.days) ? data.days.length : 0;
  }
  if (id === 'example_b-batch-ledger') {
    return data && Array.isArray(data.used) ? data.used.length : 0;
  }
  if (id.startsWith('quota-')) {
    return data && typeof data === 'object' ? 1 : 0;
  }
  return 0;
}

function inspectSource(def, root) {
  const result = loadJson(root, def.file);
  return {
    id: def.id,
    label: def.label,
    file: def.file,
    required: Boolean(def.required),
    exists: result.exists,
    jsonOk: result.ok,
    count: result.ok ? countFor(def.id, result.data) : 0,
    size: result.size,
    mtimeMs: result.mtimeMs,
    mtime: result.mtimeMs ? new Date(result.mtimeMs).toISOString() : null,
    error: result.error
  };
}

function inspectLogs(root) {
  let outDir;
  try {
    outDir = sourceAbsPath(root, LOG_DIR);
    const files = listLogFiles(outDir, 100);
    return {
      ok: true,
      dir: outDir,
      count: files.length,
      latest: files[0] || null,
      error: null
    };
  } catch (err) {
    return { ok: false, dir: '', count: 0, latest: null, error: String(err.message || err) };
  }
}

async function runSelfCheck(options = {}) {
  const {
    root,
    authManagerUrl,
    probeAuth = true,
    selfOrigin,
    timeoutMs
  } = options;

  const sources = [...JSON_SOURCES, ...QUOTA_SOURCES].map((def) => inspectSource(def, root));
  const requiredOk = sources
    .filter((source) => source.required)
    .every((source) => source.exists && source.jsonOk);
  const logs = inspectLogs(root);
  const dashboards = scanDashboards(root, { days: 7 });

  let authManager = null;
  if (probeAuth) {
    authManager = await probeAuthManager(authManagerUrl, {
      selfOrigin,
      timeoutMs: timeoutMs || 1200
    });
  }

  return {
    ok: requiredOk,
    checkedAt: new Date().toISOString(),
    root,
    sources,
    logs,
    dashboards,
    authManager
  };
}

function formatSelfCheck(report) {
  const lines = [];
  lines.push(`[自检] 根目录 ${report.root}`);
  for (const source of report.sources) {
    let mark = '[OK]';
    if (!source.exists) mark = source.required ? '[!!]' : '[--]';
    else if (!source.jsonOk) mark = '[!!]';
    const suffix = source.exists
      ? source.jsonOk
        ? `${source.count} 条`
        : `解析失败: ${source.error}`
      : '文件不存在（可选源）';
    lines.push(`${mark} ${source.label.padEnd(14, ' ')} ${source.file}  ${suffix}`);
  }
  if (report.logs.ok) {
    lines.push(
      `[OK] 近期日志       ${report.logs.dir}  ${report.logs.count} 个 pipeline-*.log`
    );
  } else {
    lines.push(`[!!] 近期日志       ${report.logs.error}`);
  }
  if (report.dashboards) {
    if (report.dashboards.exists) {
      lines.push(
        `[OK] 每日看板       ${report.dashboards.dir}  ${report.dashboards.total} 份（最近 7 天缺失 ${report.dashboards.missingRecent} 天）`
      );
    } else {
      lines.push(`[--] 每日看板       ${report.dashboards.dir}（目录不存在，可选）`);
    }
  }
  if (report.authManager) {
    const auth = report.authManager;
    if (auth.reachable) {
      const frame = auth.frame && auth.frame.allowed == null ? '未知' : auth.frame.allowed ? '允许嵌入' : '禁止嵌入';
      lines.push(`[OK] 授权中心 9876  ${auth.url}  HTTP ${auth.statusCode}  ${frame}`);
    } else {
      lines.push(`[--] 授权中心 9876  不可达（看板仍可用；账号授权页会显示启动方式）: ${auth.error}`);
    }
  }
  return lines.join('\n');
}

module.exports = {
  runSelfCheck,
  formatSelfCheck,
  inspectSource,
  inspectLogs
};