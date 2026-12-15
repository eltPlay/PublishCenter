#!/usr/bin/env node
// check_live_publish_guard.js —— 真实发布闸门禁（P0 拆雷·1012）
//
// 不变量：publish-pipeline/scripts/ 下 `test-*.js` 这个「看着像只读回归」的命名空间里，
//   凡真正调用平台适配器 `.publish(page, …)` 且不是 dryRun 的脚本，必须带 arm-gate
//   （`process.env.WB_LIVE_PUBLISH` 判定 + 拒绝路径 `process.exit`），否则判红＝「裸奔发布脚本」。
//
// 为什么要有：test-douyin/kuaishou/weibo.js 会向线上平台真发内容（发完需人工到后台删除），
//   却与只读回归测试同目录、同 `test-` 前缀；人或 AI「把 test-* 跑一遍」＝真实发布事故。
//   1012 已给这三个加 arm-gate（默认拒绝、须显式 set WB_LIVE_PUBLISH=1 才发）。本门禁**防回归**：
//   以后谁再往 `test-` 命名空间塞一个不带闸的真发布脚本，这里会红。
//
// 判据（纯静态、不联网、不启动浏览器）：对每个 `test-*.js`——
//   callsPublish = /\.publish\s*\(\s*page\b/（平台适配器发布调用的实参形态，避开 publish-feed 等同名函数误伤）
//   isDryRun     = /dryRun\s*:\s*true/           （只认真实选项，不认注释里出现的「dryRun」字样）
//   hasGate      = /WB_LIVE_PUBLISH/ 且 /process\.exit/
//   callsPublish && !isDryRun && !hasGate ⇒ 违规（裸奔）。
//
// 用法：node check_live_publish_guard.js [--dir <scripts目录>] [--selftest]
// 退出码：0=通过 / 1=有裸奔发布脚本 / 2=--selftest 断言失败
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const argv = process.argv.slice(2);
const argOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const SCRIPTS_DIR = path.resolve(argOf('--dir') || __dirname);

const CALLS_PUBLISH = /\.publish\s*\(\s*page\b/;
const DRYRUN = /dryRun\s*:\s*true/;
const GATE = /WB_LIVE_PUBLISH/;
const GATE_EXIT = /process\.exit/;

// 扫一个目录，返回 {bad:[裸奔], gated:[带闸], dry:[dryRun豁免], missing}
function scanDir(dir) {
  const bad = [], gated = [], dry = [];
  if (!fs.existsSync(dir)) return { bad, gated, dry, missing: true };
  for (const name of fs.readdirSync(dir).sort()) {
    if (!/^test-.*\.js$/.test(name)) continue;      // 只看 test- 命名空间的 .js
    let txt;
    try { txt = fs.readFileSync(path.join(dir, name), 'utf8'); } catch (e) { continue; }
    if (!CALLS_PUBLISH.test(txt)) continue;          // 不调用适配器发布 ⇒ 与本门禁无关
    if (DRYRUN.test(txt)) { dry.push(name); continue; }              // dryRun 变体 ⇒ 豁免
    if (GATE.test(txt) && GATE_EXIT.test(txt)) { gated.push(name); continue; } // 带闸 ⇒ 放行
    bad.push(name);                                   // 真发布且无闸 ⇒ 裸奔
  }
  return { bad, gated, dry, missing: false };
}

function report(r, dir) {
  console.log('===== 真实发布闸门禁（test-* 命名空间不得有裸奔发布脚本）=====');
  console.log('  扫描目录 = ' + dir);
  if (r.missing) { console.log('  [WARN] 目录不存在，跳过'); return; }
  console.log('  带闸放行 : ' + (r.gated.join(', ') || '(无)'));
  console.log('  dryRun豁免: ' + (r.dry.join(', ') || '(无)'));
  if (r.bad.length) {
    console.log('  ❌ 裸奔发布脚本（调 .publish(page 无 dryRun 又无 arm-gate）: ' + r.bad.join(', '));
    console.log('     修法（三选一）：① 加 arm-gate（无 process.env.WB_LIVE_PUBLISH 时打印拒绝并 process.exit）；');
    console.log('                    ② 改成 dryRun 变体（不产生公开内容）；③ 移出 test- 命名空间（真发布脚本别叫 test-）。');
  } else {
    console.log('  ✅ 无裸奔发布脚本');
  }
  console.log('结果：裸奔 ' + r.bad.length + ' / 带闸 ' + r.gated.length + ' / dryRun ' + r.dry.length);
}

function selftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'liveguard-'));
  let pass = 0, fail = 0;
  const assert = (n, c, got) => { if (c) { pass++; console.log('  [OK]   ' + n); } else { fail++; console.log('  [NG]   ' + n + ' —— 实测 ' + JSON.stringify(got)); } };
  const w = (name, body) => fs.writeFileSync(path.join(tmp, name), body, 'utf8');
  try {
    // 夹具：四类各造一个，逐例证明判据真能区分
    w('test-bad.js',   "const a=require('./x');\na.publish(page,item,cfg,log,out,{draft:false});\n");
    w('test-dry.js',   "const a=require('./x');\na.publish(page,item,cfg,log,out,{draft:false,dryRun:true});\n");
    w('test-gated.js', "if(process.env.WB_LIVE_PUBLISH!=='1'){console.error('refused');process.exit(3);}\nconst a=require('./x');\na.publish(page,item,cfg,log,out,{draft:false});\n");
    w('test-safe.js',  "const assert=require('assert');\nassert(1===1);\nconsole.log('ok');\n");
    w('test-feedlike.js', "const f=require('./publish-feed');\nf.publishFeed({id:1});\n");  // .publishFeed( 不应被误判
    w('test-commentdry.js', "// 只想验链路请用 dryRun 变体（如 test-weibo-dryrun.js）\nconst a=require('./x');\na.publish(page,item,cfg,log,out,{draft:false});\n"); // 注释提到 dryRun 不算豁免
    w('notatest.js',   "x.publish(page,1);\n");  // 非 test- 前缀 ⇒ 不扫
    const r = scanDir(tmp);
    assert('裸奔发布脚本被判出（test-bad.js）', r.bad.includes('test-bad.js'), r.bad);
    assert('注释里提 dryRun 但未真 dryRun:true 且无闸 ⇒ 仍判裸奔', r.bad.includes('test-commentdry.js'), r.bad);
    assert('裸奔恰为这两条（无误伤）', r.bad.length === 2, r.bad);
    assert('dryRun 变体豁免', r.dry.length === 1 && r.dry[0] === 'test-dry.js', r.dry);
    assert('带闸脚本放行', r.gated.length === 1 && r.gated[0] === 'test-gated.js', r.gated);
    assert('不发布的 test- 脚本不涉入', !r.bad.includes('test-safe.js') && !r.gated.includes('test-safe.js'), r);
    assert('.publishFeed( 不误伤', !r.bad.includes('test-feedlike.js'), r.bad);
    assert('非 test- 前缀不扫', !r.bad.includes('notatest.js'), r);

    // 真实目录：核心不变量＝无裸奔；已知的三个真发布脚本若还在则必须带闸
    const real = scanDir(SCRIPTS_DIR);
    assert('真实 scripts 目录无裸奔发布脚本', real.bad.length === 0, real.bad);
    for (const n of ['test-douyin.js', 'test-kuaishou.js', 'test-weibo.js']) {
      if (fs.existsSync(path.join(SCRIPTS_DIR, n))) {
        assert('真实目录 ' + n + ' 已带闸（在 gated 名单）', real.gated.includes(n), real.gated);
      }
    }
    if (fs.existsSync(path.join(SCRIPTS_DIR, 'test-weibo-dryrun.js'))) {
      assert('真实目录 test-weibo-dryrun.js 走 dryRun 豁免', real.dry.includes('test-weibo-dryrun.js'), real.dry);
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (e) {}
  }
  console.log('\nselftest 汇总: ' + pass + '/' + (pass + fail) + ' 通过');
  process.exit(fail ? 2 : 0);
}

function main() {
  if (argv.includes('--selftest')) return selftest();
  const r = scanDir(SCRIPTS_DIR);
  report(r, SCRIPTS_DIR);
  process.exit(r.bad.length ? 1 : 0);
}

if (require.main === module) main();
module.exports = { scanDir, CALLS_PUBLISH, DRYRUN, GATE };
