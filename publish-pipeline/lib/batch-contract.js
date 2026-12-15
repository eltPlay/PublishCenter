'use strict';

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const objectRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonemptyString = (value) => typeof value === 'string' && value.trim().length > 0;

function reject(field, message) {
  throw new Error(`批次校验失败：${field} ${message}（整批拒绝）`);
}

function validateBatch(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) reject('items', '必须是非空数组');

  const { cliEnterprise, enterpriseRegistry, adapters, configuredPlatforms, requireBody = true } = options;
  if (!objectRecord(enterpriseRegistry) || !Array.isArray(enterpriseRegistry.list) || !enterpriseRegistry.list.length) {
    reject('企业注册表.list', '必须是非空企业数组');
  }
  const enterprises = new Set();
  for (const [index, enterprise] of enterpriseRegistry.list.entries()) {
    if (!nonemptyString(enterprise)) reject(`企业注册表.list[${index}]`, '必须是非空字符串');
    if (enterprises.has(enterprise)) reject(`企业注册表.list[${index}]`, `企业重复：${enterprise}`);
    enterprises.add(enterprise);
  }
  if (!objectRecord(adapters)) reject('registry', '平台注册表必须是对象');
  if (!objectRecord(configuredPlatforms)) reject('cfg.platforms', '平台配置必须是对象');

  const targets = new Map();
  return Array.from(items, (item, index) => {
    const at = `第 ${index + 1} 项`;
    if (!objectRecord(item)) reject(at, '必须是对象');
    for (const field of ['id', 'title']) {
      if (!nonemptyString(item[field])) reject(`${at}.${field}`, '必须是非空字符串');
    }
    const enterprise = item.enterprise === undefined ? cliEnterprise : item.enterprise;
    if (!nonemptyString(enterprise)) {
      reject(`${at}.enterprise`, '必须由 item.enterprise 或显式 --enterprise 提供非空字符串，不使用 active 企业');
    }
    if (!enterprises.has(enterprise)) reject(`${at}.enterprise`, `企业不在当前注册表.list：${enterprise}`);
    if (!Array.isArray(item.platforms) || item.platforms.length === 0) reject(`${at}.platforms`, '必须是非空数组');
    const itemPlatforms = new Set();
    for (const [platformIndex, platform] of item.platforms.entries()) {
      const field = `${at}.platforms[${platformIndex}]`;
      if (!nonemptyString(platform)) reject(field, '平台必须是非空字符串');
      if (itemPlatforms.has(platform)) reject(field, `平台重复：${platform}`);
      itemPlatforms.add(platform);
      if (!own(adapters, platform) || !adapters[platform]) reject(field, `未知平台，registry 未注册：${platform}`);
      if (!own(configuredPlatforms, platform) || !configuredPlatforms[platform]) reject(field, `平台不在 cfg.platforms：${platform}`);
      const key = `${enterprise}:${item.id}:${platform}`;
      if (targets.has(key)) reject(field, `目标键重复：${key}，首次出现在第 ${targets.get(key)} 项`);
      targets.set(key, index + 1);
    }
    if (requireBody && !['html', 'content', 'markdown'].some((field) => nonemptyString(item[field]))) {
      reject(`${at}.html/content/markdown`, '至少一种正文必须是非空字符串');
    }
    return { ...item, enterprise, platforms: [...item.platforms] };
  });
}

module.exports = { validateBatch };
