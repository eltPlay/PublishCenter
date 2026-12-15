// check_batch_covers.js —— 批次 JSON 封面门（1210 立，起因＝示例企业A公众号同批 4 篇撞同一张自动封面）
// 判据（每份批次文件独立核）：
//   ① 带图 item 必须有显式 cover（md2batch 不产 cover 字段，缺了就走引擎自动挑——同批无去重历史坑）；
//      无图 item（noAutoImages 或 images 空）只报 INFO 不判负，交引擎兜底（引擎已带同批避让）。
//   ② cover 文件必须存在；
//   ③ 同批内 cover 文件名不得重复（COVER_DUP）；
//   ④ cover 必须落在 企业配图/<企业>/ 内（越界＝禁跨企业借图，与 index.js 同判据，复用 store.foreignImages）。
// 用法：runtime\node\node.exe publish-pipeline\scripts\check_batch_covers.js --file <批次1.json> [--file <批次2.json> ...]
// 退出码：0＝PASS；1＝FAIL（含用法错误）。输出末行 RESULT PASS / RESULT FAIL ...（同 check_shunqi_batch_images 惯例）。
const fs = require('fs');
const path = require('path');
const store = require('../auth-manager/store');

function main(argv) {
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--file') { files.push(argv[++i]); continue; }
    if (!argv[i].startsWith('--')) files.push(argv[i]);
  }
  if (!files.length) {
    console.log('用法：check_batch_covers.js --file <批次.json> [--file ...]');
    return 1;
  }
  const errors = [];
  const infos = [];
  for (const f of files) {
    const base = path.basename(f);
    let items;
    try { items = JSON.parse(fs.readFileSync(f, 'utf8')); }
    catch (e) { errors.push(`${base}: 批次 JSON 解析失败 ${e.message.slice(0, 80)}`); continue; }
    if (!Array.isArray(items)) { errors.push(`${base}: 顶层不是数组`); continue; }
    const seen = new Map(); // cover basename -> [item ids]
    for (const it of items) {
      const id = it.id || (it.title || '').slice(0, 16);
      const imgs = Array.isArray(it.images) ? it.images : [];
      const skip = !!it.noAutoImages;
      if (skip) continue;
      if (!it.cover) {
        if (imgs.length) errors.push(`${base}: ${id} 缺 cover（带 ${imgs.length} 图，须先 inject_cover.py 钉封面）[NO_COVER]`);
        else infos.push(`${base}: ${id} 无图无封面，交引擎兜底 [INFO]`);
        continue;
      }
      if (!fs.existsSync(it.cover)) errors.push(`${base}: ${id} cover 文件不存在：${it.cover} [COVER_MISSING_FILE]`);
      const ent = it.enterprise || '';
      if (ent) {
        const foreign = store.foreignImages(ent, it.cover, null);
        if (foreign.length) errors.push(`${base}: ${id} cover 越界（禁跨企业借图）：${foreign.join(' , ')} [COVER_FOREIGN]`);
      }
      const bn = path.basename(String(it.cover)).toLowerCase();
      if (!seen.has(bn)) seen.set(bn, []);
      seen.get(bn).push(id);
    }
    for (const [bn, ids] of seen) {
      if (ids.length > 1) errors.push(`${base}: 封面 ${bn} 被 ${ids.length} 篇共用：${ids.join(' , ')} [COVER_DUP]`);
    }
    console.log(`${base}: items=${items.length} 唯一封面=${seen.size}`);
  }
  for (const i of infos) console.log('  ℹ ' + i);
  if (errors.length) {
    for (const e of errors) console.log('  ✗ ' + e);
    console.log(`RESULT FAIL hard=${errors.length} —— 缺封面先跑 工具脚本\\inject_cover.py；撞车改 --index 或换 images 顺序后复跑本门`);
    return 1;
  }
  console.log('RESULT PASS');
  return 0;
}

process.exit(main(process.argv.slice(2)));
