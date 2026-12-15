// check_model_limits.js -- 上下文上限口径的机器门（1031 立，1105 改线）
//
// 口径（用户 1105 定，取代 1031 版；旧的 flash<=256K / 旗舰<=512K 作废）：
//   flash 档  limit.context <= 500000
//   旗舰档   默认不写 limit.context，交还供应商默认；本门只兜底已声明值 <= 1000000
//   原生只有 200K 多的免费档（ling-* / *-flash-free）保持原值，不硬抬到 500K（抬高会超真实窗口）。
//   output 也交还供应商默认，不写（它不占上下文、不预扣额度，只限单轮生成）。
//
// 为什么要门：上限写在配置文件里（库外、换机就回退），改完只靠眼看必然漏；
//   0731 那批 400K/800K 就是手改出来的两套口径。
//
// 用法：
//   node publish-pipeline/scripts/check_model_limits.js                    # 公司机现役 D:\OpenChamber\config\opencode.json
//   node publish-pipeline/scripts/check_model_limits.js --config <path>     # 任意机器（客户机用 opencode.jsonc）
//   node publish-pipeline/scripts/check_model_limits.js --config <path> --strict-output
//        --strict-output 额外把「output >= context」判负（默认只提示：这类原生值不归本门管）
//
// 退出码：0 合规 ｜ 1 有违规 ｜ 2 读不到配置 / 解析失败
//
// 判据只看配置里**声明**的 limit；运行时的生效值仍以 /api/model 为准（两者不一致＝配置没热加载）。

'use strict';

const fs = require('fs');
const path = require('path');

const FLASH_CAP = 500000;
const FLAGSHIP_CAP = 1000000;

// 档位判定与 1031 那两轮批量改动用的是同一张表：先 flash，再旗舰，其余不动。
const FLASH_RE = /flash/i;
const FLAGSHIP_RE = new RegExp(
  [
    '(^|[-/])(pro|max|opus|sol|astra|ultra|plus)([-/.]|$)',
    '^(glm-5(\\.\\d+)?|kimi-k3(\\.\\d+)?|kimi-k2\\.[56]|minimax-m[23](\\.\\d+)?|MiniMax-M2\\.\\d',
    'deepseek-v4-pro(-0813)?|gpt-5(\\.\\d+)?|gpt-6-(sol|astra)|gemini-[\\d.]+-pro|gemini-4-argon',
    'grok-4\\.[5-7]|qwen3\\.8-2\\.4t-a95b|mimo-v2\\.5|mimo-v2\\.6-pro|longcat-2\\.0',
    'muse-spark-1\\.[23]|muse-wonder-1\\.0|step-5-preview|hy3|hy4-preview)$',
  ].join('|'),
  'i'
);

const DEFAULT_CONFIG = 'D:\\OpenChamber\\config\\opencode.json';

function argv(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

// JSONC：去掉字符串外的 // 注释与尾逗号（配置文件是 jsonc，JSON.parse 直接吃会炸）
function parseJsonc(text) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

function tierOf(modelId) {
  if (FLASH_RE.test(modelId)) return 'flash';
  if (FLAGSHIP_RE.test(modelId)) return 'flagship';
  return 'other';
}

function main() {
  const cfgPath = path.resolve(argv('--config') || DEFAULT_CONFIG);
  const strictOutput = process.argv.includes('--strict-output');
  let cfg;
  try {
    cfg = parseJsonc(fs.readFileSync(cfgPath, 'utf8'));
  } catch (e) {
    console.error('[ERR] 读不到或解析不了配置: ' + cfgPath + ' :: ' + e.message);
    return 2;
  }

  const providers = cfg.providers || {};
  if (!Object.keys(providers).length) {
    console.error('[ERR] 配置里没有 providers（路径对吗？公司机在 D:\\OpenChamber\\config\\opencode.json）');
    return 2;
  }

  const stats = { flash: 0, flagship: 0, other: 0 };
  const bad = [];
  const warn = [];

  for (const [pid, prov] of Object.entries(providers)) {
    for (const [mid, model] of Object.entries((prov && prov.models) || {})) {
      const lim = model && model.limit;
      if (!lim || !lim.context) continue;
      const tier = tierOf(mid);
      stats[tier]++;
      const id = pid + '/' + mid;
      const cap = tier === 'flash' ? FLASH_CAP : tier === 'flagship' ? FLAGSHIP_CAP : 0;
      if (cap && lim.context > cap) {
        bad.push(id + '  context=' + lim.context + ' > ' + cap + '（' + tier + ' 档上限）');
      }
      if (lim.output && lim.output >= lim.context) {
        const line = id + '  output=' + lim.output + ' >= context=' + lim.context;
        if (strictOutput) bad.push(line);
        else warn.push(line);
      }
    }
  }

  const capText = 'flash<=' + FLASH_CAP + ' / 旗舰<=' + FLAGSHIP_CAP;
  const head =
    '配置: ' + cfgPath + '  口径: ' + capText + '  带 limit 的模型: flash ' + stats.flash + ' / 旗舰 ' + stats.flagship + ' / 其他 ' + stats.other;
  if (bad.length) {
    console.error('❌ ' + head);
    for (const b of bad) console.error('   · ' + b);
    if (warn.length) {
      console.error('ℹ 另有 ' + warn.length + ' 个 output>=context（原生值，未判负）:');
      for (const w of warn.slice(0, 5)) console.error('   · ' + w);
    }
    return 1;
  }
  console.log('✅ ' + head + ' —— 违规 0');
  if (warn.length) console.log('ℹ output>=context 的模型 ' + warn.length + ' 个（原生值，未判负；加 --strict-output 判负）');
  return 0;
}

process.exit(main());
