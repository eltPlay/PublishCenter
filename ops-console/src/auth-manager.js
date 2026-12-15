'use strict';

const http = require('http');
const https = require('https');

/**
 * 9876 授权中心探测：只做「可达性 + 能否被 iframe 嵌入」的头部分析。
 * 不代理页面、不读取/保存其登录态、不修改 9876 的任何文件。
 */

const DEFAULT_AUTH_URL = 'http://127.0.0.1:9876/';
const START_HINT = 'publish-pipeline\\start-auth-manager.bat';
const MAX_REDIRECTS = 2;

function originOf(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}

function analyzeFrameHeaders(headers, selfOrigin) {
  const xfo = String(headers['x-frame-options'] || '').trim().toLowerCase();
  if (xfo) {
    if (xfo.includes('deny')) {
      return { allowed: false, reason: 'X-Frame-Options: DENY' };
    }
    if (xfo.includes('sameorigin')) {
      return {
        allowed: false,
        reason: 'X-Frame-Options: SAMEORIGIN（9876 与状态台不同源）'
      };
    }
    if (xfo.includes('allow-from')) {
      return { allowed: false, reason: 'X-Frame-Options: ALLOW-FROM（浏览器兼容性不可靠）' };
    }
  }

  const csp = String(headers['content-security-policy'] || '');
  const match = /(?:^|;)\s*frame-ancestors\s+([^;]+)/i.exec(csp);
  if (match) {
    const value = match[1].trim().toLowerCase();
    if (value === "'none'") {
      return { allowed: false, reason: "CSP frame-ancestors 'none'" };
    }
    if (value === "'self'") {
      return { allowed: false, reason: "CSP frame-ancestors 'self'（仅允许同源）" };
    }
    const tokens = value.split(/\s+/).filter(Boolean);
    const self = originOf(selfOrigin).toLowerCase();
    const selfPort = (() => {
      try {
        return new URL(selfOrigin).port;
      } catch {
        return '';
      }
    })();
    const allowed = tokens.some((token) => {
      if (token === '*') return true;
      if (self && token === self) return true;
      if (token === `http://127.0.0.1:${selfPort}`) return true;
      if (token === 'http://127.0.0.1:*') return true;
      return false;
    });
    if (!allowed) {
      return {
        allowed: false,
        reason: `CSP frame-ancestors 未包含状态台来源（${value}）`
      };
    }
  }

  return {
    allowed: true,
    reason: '未声明禁止嵌入的响应头（X-Frame-Options / CSP frame-ancestors）'
  };
}

function requestOnce(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let client;
    try {
      const u = new URL(url);
      client = u.protocol === 'https:' ? https : http;
    } catch (err) {
      reject(err);
      return;
    }

    const req = client.request(
      url,
      {
        method: 'GET',
        headers: {
          'User-Agent': 'ops-console-probe/0.1 (read-only)',
          Accept: 'text/html,application/xhtml+xml'
        },
        timeout: timeoutMs
      },
      (res) => {
        const result = {
          statusCode: res.statusCode,
          headers: res.headers,
          location: res.headers.location || ''
        };
        res.resume();
        res.destroy();
        resolve(result);
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`探测超时（${timeoutMs}ms）`));
    });
    req.on('error', reject);
    req.end();
  });
}

async function probeAuthManager(authUrl = DEFAULT_AUTH_URL, options = {}) {
  const { timeoutMs = 1800, selfOrigin = 'http://127.0.0.1:9896' } = options;
  const checkedAt = new Date().toISOString();
  let current = authUrl;

  try {
    let response;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      response = await requestOnce(current, timeoutMs);
      const code = Number(response.statusCode) || 0;
      const location = response.location;
      if (code >= 300 && code < 400 && location) {
        current = new URL(location, current).toString();
        continue;
      }
      break;
    }

    return {
      url: authUrl,
      finalUrl: current,
      reachable: true,
      statusCode: response ? response.statusCode : 0,
      frame: analyzeFrameHeaders((response && response.headers) || {}, selfOrigin),
      checkedAt,
      error: null
    };
  } catch (err) {
    return {
      url: authUrl,
      finalUrl: current,
      reachable: false,
      statusCode: 0,
      frame: { allowed: null, reason: '不可达，无法判断嵌入策略' },
      checkedAt,
      error: String(err && err.message ? err.message : err)
    };
  }
}

module.exports = {
  DEFAULT_AUTH_URL,
  START_HINT,
  analyzeFrameHeaders,
  probeAuthManager
};
