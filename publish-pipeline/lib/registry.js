// registry.js —— 适配器注册中心(统一接口规范)
// 设计目标:新增平台只需写 platforms/<name>.v4.js 并符合下方 spec,自动注册,核心发布逻辑零修改。
//
// ============ 适配器接口规范(Adapter Spec) ============
// 每个适配器模块导出:
//   name:    string  平台 id(唯一,如 'csdn'/'zhihu'/'weibo')
//   meta:    object  { label, icon, capabilities:['article','draft','image_upload'] }
//   publish: async (page, item, cfg, log, outDir, opts) => result
//       - page:   Playwright Page(已连接对应平台 Chrome,登录态就绪)
//       - item:   { id, title, content, html?, summary?, images?:[], cover?, tags? }
//       - cfg:    行为配置(cfg.behavior)
//       - log:    (msg)=>void 日志回调
//       - opts:   { draft:boolean, cancel:boolean }
//       - result: { url, articleId, mode:'draft'|'publish', api:'v3'|'v4' } 或抛 Error
//   probe:  async (page, log) => any  (调试用,dump 元素或验证登录)
// 版本约定:v4 = API-based(直接调平台官方 API,优先);v3 = 填表(Playwright 模拟人类,兜底)。
// registry 自动优先 v4 覆盖同名 v3。
// ========================================================

const fs = require('fs');
const path = require('path');

const adapters = {};

function load() {
  const dir = path.join(__dirname, '..', 'platforms');
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return adapters; }
  files.filter(f => /\.(v3|v4)\.js$/.test(f)).forEach(f => {
    try {
      const adapter = require(path.join(dir, f));
      if (!adapter || !adapter.name) return;
      const isV4 = /\.v4\.js$/.test(f);
      // v4 优先覆盖同名 v3(API 模式优于填表)
      if (!adapters[adapter.name] || isV4) adapters[adapter.name] = adapter;
    } catch (e) { console.log('[registry] 跳过适配器 ' + f + ': ' + e.message.slice(0, 60)); }
  });
  return adapters;
}

function get(name) { return adapters[name]; }
function list() { return Object.values(adapters); }
function has(name) { return !!adapters[name]; }

load();

module.exports = { get, list, has, adapters };
