'use strict';

/**
 * 只读展示层的脱敏：任何 URL / 日志行 / 台账备注在出 API 前都过这里。
 * 目标：看板不展示 token、cookie、签名等凭据。宁可多抹，不可漏抹。
 */

const SECRET_KEYS = [
  'pv_sig',
  'pv_exp',
  'access_token',
  'refresh_token',
  'id_token',
  'sessdata',
  'bili_jct',
  'xsec_token',
  'csrf',
  'token',
  'cookie',
  'set-cookie',
  'authorization',
  'password',
  'passwd',
  'secret',
  'signature',
  'sig'
];

const SECRET_KEY_ALT = SECRET_KEYS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

// key=value / "key":"value" / 'key': 'value'
const KV_RE = new RegExp(
  `\\b(${SECRET_KEY_ALT})(\\b\\s*["']?\\s*[:=]\\s*)(["']?)[^\\s"'&,;<>]+`,
  'gi'
);

const HEADER_RE = /^(cookie|set-cookie|authorization|proxy-authorization)\s*:\s*.*$/gim;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const ANSI_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

function stripAnsi(text) {
  return String(text == null ? '' : text).replace(ANSI_RE, '');
}

/** 文本脱敏（日志行、备注） */
function sanitizeText(text) {
  let out = stripAnsi(String(text == null ? '' : text));
  out = out.replace(HEADER_RE, (line) => {
    const name = line.split(':')[0];
    return `${name}: ***`;
  });
  out = out.replace(BEARER_RE, 'Bearer ***');
  out = out.replace(KV_RE, (match, key, sep, quote) => `${key}${sep}${quote}***`);
  return out;
}

/** URL 脱敏：删掉敏感 query 参数，而不是整条丢弃（站点/路径仍有诊断价值） */
function sanitizeUrl(value) {
  if (!value || typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    for (const key of [...u.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (SECRET_KEYS.includes(lower)) u.searchParams.delete(key);
    }
    // URL 对象会把中文/空格重新编码；保持原样更利于阅读，但保留 origin+path 即可
    const query = u.searchParams.toString();
    return `${u.origin}${u.pathname}${query ? `?${query}` : ''}${u.hash || ''}`;
  } catch {
    return sanitizeText(raw);
  }
}

module.exports = {
  SECRET_KEYS,
  sanitizeText,
  sanitizeUrl,
  stripAnsi
};
