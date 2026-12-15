'use strict';

// auth-manager/lib/auth-service-adapter.js —— 9876 到机器侧 auth-service 的适配层。
//
// 三态开关（环境变量，默认 legacy）：
//   AUTH_SERVICE_MODE=legacy   完全不发 HTTP；9876 旧 runAuth/quickCheck/revoke 原样执行。
//   AUTH_SERVICE_MODE=shadow   9876 旧路径照常执行；只读一次 auth-service /auth/status，
//                              记录兼容差异。**绝不**把 start/revoke 复制到新服务，避免双开 Chrome。
//   AUTH_SERVICE_MODE=primary  9876 路由优先调用 auth-service；服务不可达/5xx 时回退旧路径。
//                              4xx（409 进行中、403 承接范围、400 参数）不回退，避免绕过护栏。
//
// 安全：
//   · 只允许回环 base（127.0.0.1/::1/localhost），不允许把授权命令发到别的机器；
//   · 不发送/记录密码、Cookie、profile 内容；只发 enterprise/platform 等标识；
//   · start/revoke/cancel 超时**不回退**——服务端可能已经开始动作，回退会造成双开或重复删除。
const http = require('http');
const https = require('https');
const os = require('os');
const { URL } = require('url');

const MODES = ['legacy', 'shadow', 'primary'];
const DEFAULT_BASE = 'http://127.0.0.1:9881';
const DEFAULT_TIMEOUT_MS = 15_000;
const CHECK_TIMEOUT_MS = 200_000;
const START_TIMEOUT_MS = 60_000;
const REVOKE_TIMEOUT_MS = 30_000;
const CANCEL_TIMEOUT_MS = 15_000;

class AuthServiceAdapterError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'AuthServiceAdapterError';
    this.code = code;
    this.statusCode = options.statusCode || 0;
    this.fallbackEligible = options.fallbackEligible === true;
    this.kind = options.kind || 'service';
  }
}

function loopbackHost(hostname) {
  return ['127.0.0.1', '::1', 'localhost', '[::1]'].includes(String(hostname || '').toLowerCase());
}

function normalizeMode(value) {
  const mode = String(value || 'legacy').trim().toLowerCase();
  if (!MODES.includes(mode)) {
    const error = new Error(`AUTH_SERVICE_MODE 非法：${value}（只允许 ${MODES.join('/')}）`);
    error.code = 'AUTH_SERVICE_MODE_INVALID';
    throw error;
  }
  return mode;
}

function normalizeBase(value) {
  let url;
  try { url = new URL(String(value || DEFAULT_BASE)); }
  catch {
    const error = new Error('AUTH_SERVICE_BASE 不是合法 URL');
    error.code = 'AUTH_SERVICE_BASE_INVALID';
    throw error;
  }
  if (!['http:', 'https:'].includes(url.protocol) || !loopbackHost(url.hostname)) {
    const error = new Error('AUTH_SERVICE_BASE 只允许回环地址（127.0.0.1/::1/localhost）');
    error.code = 'AUTH_SERVICE_BASE_NOT_LOOPBACK';
    throw error;
  }
  return url.toString().replace(/\/+$/, '');
}

function loadConfig(env = process.env) {
  return {
    mode: normalizeMode(env.AUTH_SERVICE_MODE || 'legacy'),
    baseUrl: normalizeBase(env.AUTH_SERVICE_BASE || DEFAULT_BASE),
    machine: String(env.AUTH_SERVICE_MACHINE || os.hostname() || 'local'),
    accountCode: String(env.AUTH_SERVICE_ACCOUNT_CODE || 'legacy'),
  };
}

function defaultLog(...args) {
  console.log('[auth-adapter]', ...args);
}

class AuthServiceAdapter {
  constructor(options = {}) {
    const cfg = loadConfig(options.env || process.env);
    this.mode = options.mode ? normalizeMode(options.mode) : cfg.mode;
    this.baseUrl = normalizeBase(options.baseUrl || cfg.baseUrl);
    this.machine = options.machine || cfg.machine;
    this.accountCode = options.accountCode || cfg.accountCode;
    this.log = typeof options.log === 'function' ? options.log : defaultLog;
    this.http = options.http || http;
    this.https = options.https || https;
    this.modeSource = options.mode ? 'option' : 'env';
  }

  get isLegacy() { return this.mode === 'legacy'; }
  get isShadow() { return this.mode === 'shadow'; }
  get isPrimary() { return this.mode === 'primary'; }

  key(ent, platform) {
    return { machine: this.machine, tenant: ent, account_code: this.accountCode, platform };
  }

  request(method, path, body, options = {}) {
    const target = new URL(this.baseUrl + path);
    const payload = body === undefined ? null : JSON.stringify(body);
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
    const transport = target.protocol === 'https:' ? this.https : this.http;
    const action = options.action || 'request';
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (error, value) => {
        if (settled) return;
        settled = true;
        if (error) reject(error); else resolve(value);
      };
      const req = transport.request({
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        method,
        timeout: timeoutMs,
        headers: payload ? {
          accept: 'application/json',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        } : { accept: 'application/json' },
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
          if (raw.length > 256 * 1024) req.destroy();
        });
        res.on('end', () => {
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              return done(new AuthServiceAdapterError(
                'AUTH_SERVICE_BAD_RESPONSE',
                'auth-service 返回了非 JSON 对象',
                { fallbackEligible: false, kind: 'bad-response', statusCode: res.statusCode },
              ));
            }
            return done(null, parsed);
          }
          const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
          const code = typeof record.error === 'string' ? record.error : `AUTH_SERVICE_HTTP_${res.statusCode}`;
          const message = typeof record.message === 'string' ? record.message : (raw.slice(0, 200) || `auth-service HTTP ${res.statusCode}`);
          const serverError = [502, 503, 504].includes(res.statusCode);
          const missingRoute = res.statusCode === 404;
          done(new AuthServiceAdapterError(code, message, {
            statusCode: res.statusCode,
            fallbackEligible: serverError || missingRoute,
            kind: 'http',
          }));
        });
      });
      req.on('timeout', () => {
        req.destroy();
        done(new AuthServiceAdapterError(
          'AUTH_SERVICE_TIMEOUT',
          `auth-service ${action} 超时（${timeoutMs}ms）`,
          { fallbackEligible: false, kind: 'timeout' },
        ));
      });
      req.on('error', (error) => {
        const code = error && error.code ? String(error.code) : 'AUTH_SERVICE_UNREACHABLE';
        done(new AuthServiceAdapterError(
          'AUTH_SERVICE_UNREACHABLE',
          `auth-service 不可达（${code}）：${String(error && error.message || error).slice(0, 160)}`,
          { fallbackEligible: true, kind: 'network' },
        ));
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  async start(ent, platform) {
    const body = await this.request('POST', '/auth/start', {
      ...this.key(ent, platform), method: 'auto',
    }, { timeoutMs: START_TIMEOUT_MS, action: 'start' });
    if (body.ok !== true || !body.status) {
      throw new AuthServiceAdapterError('AUTH_SERVICE_BAD_RESPONSE', 'auth-service start 返回缺少 status', {
        fallbackEligible: false, kind: 'bad-response',
      });
    }
    return {
      ok: true,
      started: true,
      platform,
      enterprise: ent,
      via: 'auth-service',
      request_id: body.request_id || null,
      status: body.status,
    };
  }

  async status(ent, platform) {
    const query = new URLSearchParams(this.key(ent, platform)).toString();
    return this.request('GET', '/auth/status?' + query, undefined, {
      timeoutMs: DEFAULT_TIMEOUT_MS, action: 'status',
    });
  }

  async check(ent, platform) {
    const body = await this.request('POST', '/auth/check', this.key(ent, platform), {
      timeoutMs: CHECK_TIMEOUT_MS, action: 'check',
    });
    const status = body.status || {};
    const message = status.message || (body.ok === true ? null : '页面判据未登录');
    return {
      ok: body.ok === true && status.authorized === true,
      skipped: status.error_code === 'AUTH_SKIPPED_BUSY',
      msg: message,
      err: body.ok === true ? null : (status.error_code || 'AUTH_CHECK_FAILED'),
      url: null,
      via: 'auth-service',
      status,
    };
  }

  async revoke(ent, platform) {
    const body = await this.request('POST', '/auth/revoke', this.key(ent, platform), {
      timeoutMs: REVOKE_TIMEOUT_MS, action: 'revoke',
    });
    const details = body.details || {};
    return {
      ok: body.ok === true,
      platform,
      enterprise: ent,
      killed: details.killed === true,
      profileDeleted: details.profile_deleted === true,
      err: details.error || null,
      via: 'auth-service',
      status: body.status || null,
    };
  }

  async cancel(ent, platform) {
    const body = await this.request('POST', '/auth/cancel', this.key(ent, platform), {
      timeoutMs: CANCEL_TIMEOUT_MS, action: 'cancel',
    });
    return {
      ok: body.ok === true,
      cancelled: body.cancelled === true,
      platform,
      enterprise: ent,
      via: 'auth-service',
      status: body.status || null,
      details: body.details || null,
    };
  }

  /** shadow：只读一侧，不复制写动作；失败只记日志，绝不影响 legacy。 */
  async shadowStatus(ent, platform, action = 'status') {
    if (!this.isShadow) return null;
    try {
      const status = await this.status(ent, platform);
      this.log(`shadow action=${action} ent=${ent} platform=${platform} state=${status.state || 'unknown'} authorized=${status.authorized === true}`);
      return status;
    } catch (error) {
      this.log(`shadow action=${action} ent=${ent} platform=${platform} 读取失败（不影响 legacy）：${error.code || 'ERROR'} ${error.message || error}`);
      return null;
    }
  }

  shouldFallback(action, error) {
    if (!error) return false;
    if (error.fallbackEligible !== true) return false;
    // start/revoke/cancel 超时不回退：服务端可能已经开始动作，回退会制造重复授权/重复删除。
    if (error.kind === 'timeout' && ['start', 'revoke', 'cancel'].includes(action)) return false;
    return true;
  }
}

function createFromEnv(options = {}) {
  try {
    return new AuthServiceAdapter(options);
  } catch (error) {
    const log = typeof options.log === 'function' ? options.log : defaultLog;
    log(`初始化失败，按 legacy 运行：${error.code || 'ERROR'} ${error.message || error}`);
    try {
      return new AuthServiceAdapter({
        mode: 'legacy',
        baseUrl: DEFAULT_BASE,
        machine: options.machine,
        accountCode: options.accountCode,
        log: options.log,
      });
    } catch {
      // 连默认回环地址都构不出来时，给一个不发 HTTP 的 legacy 对象，保证 9876 旧路径可用。
      return { mode: 'legacy', isLegacy: true, isShadow: false, isPrimary: false, log };
    }
  }
}

module.exports = {
  AuthServiceAdapter,
  AuthServiceAdapterError,
  createFromEnv,
  loadConfig,
  normalizeMode,
  normalizeBase,
  MODES,
  DEFAULT_BASE,
  DEFAULT_TIMEOUT_MS,
  CHECK_TIMEOUT_MS,
  START_TIMEOUT_MS,
  REVOKE_TIMEOUT_MS,
  CANCEL_TIMEOUT_MS,
};