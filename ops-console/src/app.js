'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadJson } = require('./sources');
const {
  JSON_SOURCES,
  QUOTA_SOURCES,
  logDirAbs,
  sourceAbsPath
} = require('./source-defs');
const {
  summarizeProgress,
  groupBatches,
  listFailures,
  countBatches,
  FAILURE_STATUSES
} = require('./parsers/progress');
const { parseLedger, summarizeLedgers } = require('./parsers/ledgers');
const { summarizeShadow } = require('./parsers/shadow');
const { parseQuota } = require('./parsers/quotas');
const { listLogFiles, readLogTail } = require('./parsers/logs');
const { scanDashboards, findDashboardByDate, resolveDashboardAsset, DASHBOARD_DIR } = require('./parsers/dashboards');
const { inspectSource, inspectLogs } = require('./selfcheck');
const {
  DEFAULT_AUTH_URL,
  START_HINT,
  probeAuthManager
} = require('./auth-manager');
const { clampInt, localDateString } = require('./common');
const { sanitizeText, sanitizeUrl } = require('./sanitize');

const DEFAULT_PORT = 9896;
const AUTH_CACHE_MS = 5000;

const STATIC_ROUTES = new Map([
  ['/', { rel: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { rel: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/assets/app.js', { rel: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/assets/styles.css', { rel: 'styles.css', type: 'text/css; charset=utf-8' }],
  ['/vendor/vue.global.prod.js', { rel: 'vendor/vue.global.prod.js', type: 'text/javascript; charset=utf-8' }],
  ['/favicon.svg', { rel: 'favicon.svg', type: 'image/svg+xml' }]
]);

function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  };
}

function cspFor(authManagerUrl) {
  let frameOrigin = 'http://127.0.0.1:9876';
  try {
    frameOrigin = new URL(authManagerUrl).origin;
  } catch {
    // 保持默认
  }
  return [
    "default-src 'self'",
    // Vue 全局构建在浏览器内编译模板，需要 unsafe-eval；无构建步骤的代价，README 有说明
    "script-src 'self' 'unsafe-eval'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    `frame-src 'self' ${frameOrigin}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'"
  ].join('; ');
}

function sendJson(req, res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function sendText(req, res, status, text, type = 'text/plain; charset=utf-8') {
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(status, {
    ...securityHeaders(),
    'Content-Type': type,
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function sanitizeDashboardHtml(html) {
  return String(html).replace(
    /(\b(?:href|src)\s*=\s*)(["'])([^"']*)\2/gi,
    (match, prefix, quote, rawUrl) => {
      const url = String(rawUrl).trim();
      if (!/^https?:/i.test(url)) return match;
      const decoded = url.replace(/&amp;/g, '&');
      const safe = sanitizeUrl(decoded).replace(/&/g, '&amp;');
      return `${prefix}${quote}${safe}${quote}`;
    }
  );
}

function dashboardCsp() {
  return [
    "default-src 'self' data: https:",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'self'"
  ].join('; ');
}

const ASSET_CONTENT_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject'
};

function contentTypeForAsset(fileName) {
  return ASSET_CONTENT_TYPES[path.extname(fileName).toLowerCase()] || 'application/octet-stream';
}

function createApp(options = {}) {
  const root = path.resolve(options.root || path.resolve(__dirname, '..', '..'));
  const publicDir = path.resolve(options.publicDir || path.resolve(__dirname, '..', 'public'));
  const authManagerUrl = options.authManagerUrl || DEFAULT_AUTH_URL;
  const port = Number(options.port) || DEFAULT_PORT;
  const selfOrigin = options.selfOrigin || `http://127.0.0.1:${port}`;
  const startedAt = Date.now();
  const csp = cspFor(authManagerUrl);

  let authCache = { at: 0, value: null, inflight: null };

  function getProgressRaw() {
    const result = loadJson(root, 'publish-pipeline/progress.json');
    return result.ok && result.data && typeof result.data === 'object' ? result.data : {};
  }

  function loadLedgers() {
    return JSON_SOURCES.filter((def) => def.id.startsWith('daily-')).map((def) =>
      parseLedger(def.id, def.label, def.file, loadJson(root, def.file))
    );
  }

  function loadQuotaItems() {
    const items = [];
    const sources = [];
    for (const def of QUOTA_SOURCES) {
      const result = loadJson(root, def.file);
      sources.push({
        id: def.id,
        label: def.label,
        file: def.file,
        exists: result.exists,
        ok: result.ok,
        error: result.error
      });
      if (result.ok) {
        const item = parseQuota(def, result.data);
        if (item) items.push(item);
      }
    }
    return { items, sources };
  }

  function loadShadow() {
    const result = loadJson(root, 'publish-pipeline/out/daily-runner/shadow-ledger.json');
    return result.ok
      ? summarizeShadow(result.data, 7)
      : { totalDays: 0, updatedAt: '', latest: null, recent: [] };
  }

  function loadexample_bBatches(limit = 20) {
    const result = loadJson(root, 'publish-pipeline/example_b-batch-ledger.json');
    if (!result.ok || !result.data || !Array.isArray(result.data.used)) {
      return { ok: false, error: result.error || '无 used 数组', items: [] };
    }
    const items = result.data.used
      .filter((row) => row && typeof row === 'object')
      .map((row) => ({
        batch: Number(row.batch) || 0,
        date: String(row.date || ''),
        docx: sanitizeText(row.docx || ''),
        articles: Number(row.articles) || 0,
        orders: String(row.orders || '')
      }))
      .sort((a, b) => b.batch - a.batch || b.date.localeCompare(a.date))
      .slice(0, limit);
    return { ok: true, error: null, items };
  }

  function sourceHealth() {
    return [...JSON_SOURCES, ...QUOTA_SOURCES].map((def) => inspectSource(def, root));
  }

  function buildOverview() {
    const today = localDateString();
    const progressRaw = getProgressRaw();
    const progress = summarizeProgress(progressRaw, today);
    const ledgers = summarizeLedgers(loadLedgers(), today);
    const shadow = loadShadow();
    const quotas = loadQuotaItems();
    const logs = inspectLogs(root);
    const dashboards = scanDashboards(root, { today, days: 14 });

    return {
      generatedAt: new Date().toISOString(),
      machine: os.hostname(),
      mode: '单机只读',
      root,
      progress: {
        ...progress,
        batches: countBatches(progressRaw)
      },
      dailyRuns: ledgers,
      shadow,
      failures: {
        counts: {
          failed: progress.byStatus.failed || 0,
          retry: progress.byStatus.retry || 0,
          blocked: progress.byStatus.blocked || 0
        }
      },
      quotas: {
        count: quotas.items.length,
        items: quotas.items.map((item) => ({
          id: item.id,
          label: item.label,
          enterprise: item.enterprise,
          updatedAt: item.updatedAt,
          accountCount: item.totals.accountCount,
          totals: item.totals
        }))
      },
      logs: {
        ok: logs.ok,
        count: logs.count,
        latest: logs.latest,
        dir: logs.dir,
        error: logs.error
      },
      dashboard: {
        total: dashboards.total,
        missingRecent: dashboards.missingRecent,
        latest: dashboards.latest
          ? {
              date: dashboards.latest.date,
              fileName: dashboards.latest.fileName,
              size: dashboards.latest.size,
              mtime: dashboards.latest.mtime,
              previewUrl: dashboards.latest.previewUrl,
              downloadUrl: dashboards.latest.downloadUrl,
              metrics: dashboards.latest.metrics
            }
          : null
      },
      sources: sourceHealth()
    };
  }

  function buildBatches(searchParams) {
    const limit = clampInt(searchParams.get('limit'), 1, 300, 100);
    const enterprise = searchParams.get('enterprise') || '';
    const q = searchParams.get('q') || '';
    const status = searchParams.get('status') || '';
    const progressRaw = getProgressRaw();
    const taskGroups = groupBatches(progressRaw, { limit, enterprise, q, status });
    const today = localDateString();
    const runs = summarizeLedgers(loadLedgers(), today, 500);

    return {
      generatedAt: new Date().toISOString(),
      taskGroups,
      example_bBatches: loadexample_bBatches(20),
      runs: {
        today,
        total: runs.recent.length,
        files: runs.files.map((file) => ({
          id: file.id,
          label: file.label,
          runCount: file.runCount,
          todayCount: file.todayCount,
          latest: file.latest,
          ok: file.ok,
          error: file.error
        })),
        todayRuns: runs.todayRuns,
        recent: runs.recent
      }
    };
  }

  function buildFailures(searchParams) {
    const limit = clampInt(searchParams.get('limit'), 1, 500, 200);
    const enterprise = searchParams.get('enterprise') || '';
    const rawStatus = searchParams.get('status') || '';
    let statuses = FAILURE_STATUSES;
    if (rawStatus && rawStatus !== 'all') {
      const requested = rawStatus
        .split(',')
        .map((s) => s.trim())
        .filter((s) => FAILURE_STATUSES.includes(s));
      if (requested.length) statuses = requested;
    }
    return {
      generatedAt: new Date().toISOString(),
      ...listFailures(getProgressRaw(), { statuses, enterprise, limit })
    };
  }

  function buildQuotas() {
    const quotas = loadQuotaItems();
    return {
      generatedAt: new Date().toISOString(),
      disclaimer:
        '目标值来自 publish-pipeline/cron 配置快照，不是平台实时剩余额度；实际可发量以平台后台与配额脚本现算为准。',
      items: quotas.items,
      sources: quotas.sources
    };
  }

  function buildLogs(searchParams) {
    const outDir = logDirAbs(root);
    const files = listLogFiles(outDir, 30);
    const requested = searchParams.get('file') || '';
    const selectedFile = requested || (files[0] ? files[0].file : '');
    if (!selectedFile) {
      return {
        generatedAt: new Date().toISOString(),
        files,
        selected: null,
        disclaimer: '日志只在服务端读取尾部，不落盘、不转发到外部。'
      };
    }
    if (requested && !files.some((file) => file.file === requested)) {
      return { error: '日志文件名不在白名单内', status: 400 };
    }
    const limit = clampInt(searchParams.get('limit'), 1, 1000, 200);
    const tail = readLogTail(outDir, selectedFile, limit);
    if (!tail.ok) return { error: tail.error, status: 400 };
    return {
      generatedAt: new Date().toISOString(),
      files,
      selected: tail,
      disclaimer: '已对 pv_sig/pv_exp/token/cookie 等凭据做展示脱敏；日志只读尾部，不落盘。'
    };
  }

  function buildDashboards(searchParams) {
    const days = clampInt(searchParams.get('days'), 1, 60, 14);
    const scan = scanDashboards(root, { days });
    return {
      generatedAt: new Date().toISOString(),
      ...scan,
      commands: {
        scheduledTask: 'PublishCenter-DailyDashboard（每日 08:40，生成 + 对账 + 部署 + 早报）',
        htmlOnly: 'runtime\\node\\node.exe publish-pipeline\\scripts\\day_dashboard.js --date <YYYY-MM-DD>',
        pipeline: 'runtime\\node\\node.exe publish-pipeline\\scripts\\daily_dashboard_cron.js --date <YYYY-MM-DD>'
      },
      note:
        '只读扫描产物库/文档/_运营/看板；未生成日期只给命令提示，状态台不会执行生成、部署或推送。'
    };
  }

  function sendDashboardPreview(req, res, ymd, relAsset) {
    const asset = resolveDashboardAsset(root, ymd, relAsset);
    if (!asset) {
      sendText(req, res, 404, '看板文件不存在或路径不在白名单内');
      return;
    }

    let body;
    try {
      body = asset.isHtml ? sanitizeDashboardHtml(fs.readFileSync(asset.abs, 'utf8')) : fs.readFileSync(asset.abs);
    } catch {
      sendText(req, res, 500, '看板文件读取失败');
      return;
    }

    const headers = {
      ...securityHeaders(),
      'Content-Type': asset.isHtml ? 'text/html; charset=utf-8' : contentTypeForAsset(asset.fileName),
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'Content-Disposition': 'inline'
    };
    if (asset.isHtml) {
      headers['Content-Security-Policy'] = dashboardCsp();
      headers['X-Frame-Options'] = 'SAMEORIGIN';
    }
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function sendDashboardDownload(req, res, dateParam) {
    const ymd = String(dateParam || '').replace(/-/g, '');
    if (!/^\d{8}$/.test(ymd)) {
      sendJson(req, res, 400, { error: '日期格式应为 YYYYMMDD' });
      return;
    }
    const item = findDashboardByDate(root, ymd);
    if (!item) {
      sendJson(req, res, 404, { error: `未生成 ${ymd} 的每日看板` });
      return;
    }
    let body;
    try {
      body = sanitizeDashboardHtml(fs.readFileSync(sourceAbsPath(root, `${DASHBOARD_DIR}/${item.relPath}`), 'utf8'));
    } catch {
      sendJson(req, res, 500, { error: '看板文件读取失败' });
      return;
    }
    const encodedName = encodeURIComponent(item.fileName);
    res.writeHead(200, {
      ...securityHeaders(),
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="daily-dashboard-${ymd}.html"; filename*=UTF-8''${encodedName}`
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  async function getAuthStatus(force) {
    const now = Date.now();
    if (!force && authCache.value && now - authCache.at < AUTH_CACHE_MS) {
      return authCache.value;
    }
    if (authCache.inflight) return authCache.inflight;
    authCache.inflight = probeAuthManager(authManagerUrl, { selfOrigin })
      .then((value) => {
        authCache = { at: Date.now(), value, inflight: null };
        return value;
      })
      .catch((err) => {
        authCache.inflight = null;
        return {
          url: authManagerUrl,
          reachable: false,
          statusCode: 0,
          frame: { allowed: null, reason: '探测异常' },
          checkedAt: new Date().toISOString(),
          error: String(err && err.message ? err.message : err)
        };
      });
    return authCache.inflight;
  }

  function staticFile(req, res, route) {
    const abs = path.resolve(publicDir, route.rel);
    const relCheck = path.relative(publicDir, abs);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      sendText(req, res, 404, 'Not Found');
      return;
    }
    let body;
    try {
      body = fs.readFileSync(abs);
    } catch {
      sendText(req, res, 500, '静态资源缺失');
      return;
    }
    const headers = {
      ...securityHeaders(),
      'Content-Type': route.type,
      'Content-Length': body.length,
      'Cache-Control': 'no-cache'
    };
    if (route.type.startsWith('text/html')) {
      headers['Content-Security-Policy'] = csp;
      headers['X-Frame-Options'] = 'DENY';
    }
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      sendText(req, res, 400, 'Bad Request');
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendJson(req, res, 405, {
        error: 'read-only',
        message: '状态台只提供 GET/HEAD；没有写入接口。'
      });
      return;
    }

    try {
      if (url.pathname.startsWith('/api/')) {
        switch (url.pathname) {
          case '/api/health': {
            const sources = sourceHealth();
            const logs = inspectLogs(root);
            sendJson(req, res, 200, {
              ok: sources.filter((s) => s.required).every((s) => s.exists && s.jsonOk),
              generatedAt: new Date().toISOString(),
              uptimeSec: Math.round((Date.now() - startedAt) / 1000),
              machine: os.hostname(),
              mode: '单机只读',
              root,
              authManagerUrl,
              sources,
              logs
            });
            return;
          }
          case '/api/overview':
            sendJson(req, res, 200, buildOverview());
            return;
          case '/api/batches':
            sendJson(req, res, 200, buildBatches(url.searchParams));
            return;
          case '/api/failures':
            sendJson(req, res, 200, buildFailures(url.searchParams));
            return;
          case '/api/quotas':
            sendJson(req, res, 200, buildQuotas());
            return;
          case '/api/dashboards':
            sendJson(req, res, 200, buildDashboards(url.searchParams));
            return;
          case '/api/dashboards/download':
            sendDashboardDownload(req, res, url.searchParams.get('date'));
            return;
          case '/api/logs': {
            const payload = buildLogs(url.searchParams);
            if (payload.error) {
              sendJson(req, res, payload.status || 400, { error: payload.error });
              return;
            }
            sendJson(req, res, 200, payload);
            return;
          }
          case '/api/auth-manager': {
            const force = url.searchParams.get('probe') === '1';
            const status = await getAuthStatus(force);
            sendJson(req, res, 200, {
              ...status,
              startHint: START_HINT,
              note: '只探测可达性与 iframe 嵌入策略；不代理 9876 页面、不读取或保存其登录态。'
            });
            return;
          }
          default:
            sendJson(req, res, 404, { error: '未知 API' });
            return;
        }
      }

      const route = STATIC_ROUTES.get(url.pathname);
      if (route) {
        staticFile(req, res, route);
        return;
      }

      if (url.pathname.startsWith('/daily-dashboard/')) {
        let decodedPath;
        try {
          decodedPath = decodeURIComponent(url.pathname.slice('/daily-dashboard/'.length));
        } catch {
          sendText(req, res, 400, 'Bad Request');
          return;
        }
        const parts = decodedPath.split('/');
        const ymd = parts[0];
        if (!/^\d{8}$/.test(ymd)) {
          sendText(req, res, 404, 'Not Found');
          return;
        }
        const relAsset = parts.slice(1).join('/');
        if (!relAsset && !url.pathname.endsWith('/')) {
          res.writeHead(302, { Location: `${url.pathname}/` });
          res.end();
          return;
        }
        sendDashboardPreview(req, res, ymd, relAsset);
        return;
      }

      sendText(req, res, 404, 'Not Found');
    } catch (err) {
      console.error(`[ops-console] 请求处理失败 ${req.method} ${url.pathname}:`, err);
      sendJson(req, res, 500, {
        error: 'internal',
        message: '只读状态台内部错误，详见服务端控制台。'
      });
    }
  }

  return {
    handler,
    root,
    publicDir,
    authManagerUrl,
    selfOrigin
  };
}

module.exports = {
  DEFAULT_PORT,
  STATIC_ROUTES,
  createApp,
  cspFor
};
