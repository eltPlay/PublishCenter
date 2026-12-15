#!/usr/bin/env node
/**
 * scripts/check-script-browser-cleanup.js —— 「独立浏览器脚本必须统一收尾」门禁（0928 立，#3）
 *
 * 为什么要有（0927 实测取证）：工具脚本\repair-example_d-0927.js 跑完留下一个停在顺企网产品表单页的窗口，
 * 空闲回收器的判据④「实例里有活页面就不关」从此每晚放过它，瘦身 A 段四晚每晚白让路 55.3 MB。
 * 根因不是那一个脚本，是**这类脚本压根没有收尾约定**：全仓只有 publish-pipeline\index.js 的 finally 调
 * closeWorkPages，同样裸奔的独立脚本一抓一大把。按 0908 元规则「纯文本规则在批量作业里默认会被漏掉，
 * 脚本校验才算生效」，把「接了浏览器就要收尾」做成门禁——**新增脚本忘接线时当场红**，而不是等四天后的内存曲线。
 *
 * 扫描面（两个 glob，不递归、不碰 _archive）：
 *   工具脚本/*.js  +  publish-pipeline/scripts/*.js
 * 判据：
 *   CONNECT 命中 = 出现**调用形态**的 connectOverCDP( / ensureChrome( （注释里提一嘴不算，
 *     这是 工具脚本\geo_chrome.js 曾被误报的原因：它只在注释里写了这个单词）
 *   CLEANUP 命中 = 出现 closeWorkPages( / recycleInstance( / withBrowserCleanup(，
 *     或 GEO 9222 那条链的等价口径 geoChrome.guard(（两者任一即可，见规范/发布管线运维.md 的分工）
 *   B1  CONNECT 且非 CLEANUP 且不在白名单 ⇒ 判红（裸奔脚本）
 *   B2  白名单条目必须带**非空理由**；没理由 = 该条无效 = 该脚本照常判红
 *   B3  白名单条目对应文件已不存在 ⇒ 判红（清单过期比没清单更坏，会让人以为已经查过了）
 *   B4  接线**形态**本身：`withBrowserCleanup(async ...)` 的闭尾不许多一个 ()（那是去调用返回的
 *       Promise ⇒ TypeError: not a function，脚本死在主流程之前），也不许没有闭尾行
 *       —— 0928 实跑 fetch-weixin-published-links.js 当场抓到 33 个文件全踩这个坑，
 *       而 node --check 与 B1 两个都看不见 ⇒ 光靠语法检查和「有没有引用」是不够的。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\check-script-browser-cleanup.js          # 全量对账
 *   runtime\node\node.exe publish-pipeline\scripts\check-script-browser-cleanup.js --list    # 只打裸奔名单
 *   runtime\node\node.exe publish-pipeline\scripts\check-script-browser-cleanup.js --json    # 机器可读
 *   runtime\node\node.exe publish-pipeline\scripts\check-script-browser-cleanup.js --selftest # 假 root 证明能红
 *
 * ⚠ 门禁只断言「接没接收尾」这一件事，不判断收尾接得对不对路径；接线的行为正确性由
 *   publish-pipeline\scripts\test-browser-cleanup.js（假 CDP + 假 ctx）钉。
 */
const fs = require('fs');
const path = require('path');
const { WS_ROOT } = require('../lib/wsroot');

const argv = process.argv.slice(2);
const SELFTEST = argv.includes('--selftest');
const LIST = argv.includes('--list');
const AS_JSON = argv.includes('--json');

// 调用形态才算数：允许 `chromium.connectOverCDP(` / `driver.ensureChrome(` / `ensureChrome(`
const CONNECT_RE = /\b(?:connectOverCDP|ensureChrome)\s*\(/;
// 两条合法收尾口径都算数（规范/发布管线运维.md 的分工：closeWorkPages 管适配器实例页面，
// geo_chrome 的 guard() 管 GEO 9222——那条链是多个脚本接力用同一个实例，只能收自己开过的页）：
// 1208 新增实例级兜底：enableExitCleanup() 安装「本次自己拉起的实例」退出兜底，
//   recycleLaunched() 在正常/异常路径主动关；二者任一都算真实收尾（只关自己 spawn 的，不碰复用实例）。
const CLEANUP_RE = /\b(?:closeWorkPages|recycleInstance|recycleLaunched|withBrowserCleanup|enableExitCleanup)\s*\(|\bgeoChrome\s*\.\s*guard\s*\(/;

const FACES = [
  path.join('工具脚本'),
  path.join('publish-pipeline', 'scripts'),
];

// 白名单：连了浏览器但**不该**收尾的脚本，逐条写清为什么。
// 判据＝「留页面/留实例本身就是这个脚本的产品」或「它压根不持有可收尾的东西」。
// ⚠ 无理由（why 为空串）等于没登记；新脚本进来必须补一句为什么，不许默默扩名单。
const WHITELIST = [
  {
    file: path.join('publish-pipeline', 'scripts', 'test-enterprise-lifecycle.js'),
    why: '纯夹具：文件顶部的 chromium 是注入给 VM 的**假件**（connectOverCDP/pages 全是桩，只记事件），'
      + '全文件不安装/不连接任何真实浏览器，没有可收尾的对象。真浏览器路径在 test-enterprise-ui.js（已接 withBrowserCleanup）。',
  },
  {
    file: path.join('工具脚本', 'geo_chrome.js'),
    why: '它本身就是 GEO 9222 那条收尾实现（guard/close-mine/close-all 三个 CLI 动作），自身从不建页面——'
      + 'require 它的脚本才是收尾方，给它再接一层是循环依赖。',
  },
  {
    file: path.join('publish-pipeline', 'scripts', 'open-platform.js'),
    why: '产品就是把平台后台页**留在实例里给人工看/扫码**，并顺手写 watch 心跳（判据①）。'
      + '给它加收尾等于把授权窗口关掉——AGENTS.md「授权全人工」与「授权窗口必须可见」直接受损。',
  },
  {
    file: path.join('工具脚本', 'weixin_auth_watch.js'),
    why: '同上：它复用 ctx.pages()[0] 那张公众号授权页盯扫码结果，页面是人工要扫码的现场，收掉就断流程。',
  },
  {
    file: path.join('工具脚本', 'verify_ports_isolation_0915.js'),
    why: '不持有 Playwright ctx（只用 driver.ensureChrome 起实例 + lib/cdp.js 裸 HTTP 读 Cookie），'
      + '没有可调 closeWorkPages 的对象；且脚本末尾**刻意**留两个实例给人工核对端口隔离。',
  },
  {
    file: path.join('publish-pipeline', 'scripts', 'auth_cookie_probe.js'),
    why: '只读探针：connectOverCDP 连的是**别人已经在跑的**实例，只读 Cookie 名字并 browser.close() 断开 CDP'
      + '（对 CDP 连接只是断线，不会关页面）；它从不建页面、不持有实例，收尾对象不存在。'
      + '收页面反而会打断正在执行的发布/授权（1026 用它取证微信公众号登录态时，实例里还有人工扫码页）。',
  },
  {
    file: path.join('publish-pipeline', 'scripts', 'check-weixin-drafts.js'),
    why: '只读草稿箱列表：连 --keep-open 留下的 9537 实例，只开一张列表页、读完即关自己那张。'
      + '不接 closeWorkPages 是刻意的——那会把「留给人工群发的草稿编辑页」一起关掉（1106 用户定）；'
      + '它不建实例、不持有草稿页，收尾对象不存在。',
  },
  {
    file: path.join('publish-pipeline', 'scripts', 'sohu_index_probe.js'),
    why: '收录探针：查百度必须走真实浏览器（裸请求被反爬），所以它 connectOverCDP 连的是**已经在跑**的实例，'
      + '只开自己一张百度搜索页、查完关掉自己那张。不接 closeWorkPages 是刻意的——那会把用户正开着的'
      + '搜狐后台页一起收掉（1113 用户定「窗口别关」）；它不建实例、不持有别人的页，收尾对象只有自己那一张。',
  },
  {
    file: path.join('工具脚本', 'probe_cdp_browser_close.js'),
    why: '一次性取证脚本（1201 为 E1/E2 定论写的）：`--what close` 那一路必须在实验里调 browser.close() 看端口还在不在——'
      + '那正是被验证的对象，加统一收尾等于把实验结论提前抹掉；`--what spawn/check` 只起进程、探端口，不持有页面。'
      + '它只碰独立端口＋临时 profile，绝不碰 9444/9222 挂着登录态的实例。',
  },
  {
    file: path.join('工具脚本', 'ai_history_reader.js'),
    why: '只读采集：connectOverCDP 连的是别处已经在跑的实例，自己 ctx.newPage() 开一张工作页、结束时只关这张页；'
      + '实例与登录态不归它管，回收实例会打断正在进行的发布/授权（同一实例由多角色共用）。',
  },
];

function readIf(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } }

// 门禁自己不参加 B4 形态检查：它的源码里必然写着 `withBrowserCleanup(async ` 这种**被检字符串**
// （正则与报错文案都要提它），自检会恒判 tail-missing——0928 --selftest 第一跑就是自己被自己绊住。
// ⚠ 只豁免形态检查：B1（有没有收尾）对它是自然通过的，别把这文件从扫描面整体摘掉。
const SELF_REL = path.join('publish-pipeline', 'scripts', 'check-script-browser-cleanup.js');

// B4：接线形态本身也要能红（0928 实跑抓到的真错）。
// `withBrowserCleanup(async () => {...}, { port })` 返回的是 Promise，原 IIFE 尾巴上那个 `()`
// 必须删掉；留着就变成「调用一个 Promise」⇒ TypeError: not a function，脚本**当场死在主流程之前**，
// 而 node --check 与 B1 都看不出（语法合法、也确实引用了 withBrowserCleanup）。
const TAIL_BAD_RE = /^\}, \{[^}]*\}\)\(\)/;                       // },  { port })()  ← 多了一次调用
const TAIL_OK_RE = /^\}, \{[^}]*\}\)(?:\.catch|;|\s*$)/;          // },  { port }); / }).catch(
function checkWiringShape(src, relFile) {
  if (relFile === SELF_REL) return null;              // 门禁源码里必然写着被检字符串，见上方 SELF_REL 注释
  if (!/withBrowserCleanup\(async /.test(src)) return null;
  const lines = src.split(/\r?\n/);
  if (lines.some((l) => TAIL_BAD_RE.test(l))) return 'tail-called';
  // 单行写法（`await withBrowserCleanup(async () => {...}, { port });`）同样合法，所以「找不到闭尾」
  // 还要用不带行首锚点再认一次——0928 第一版把测试文件自己的单行用法误判成了 tail-missing。
  if (!lines.some((l) => TAIL_OK_RE.test(l)) && !/\}, \{[^}]*\}\)(?:\.catch|;)/.test(src)) return 'tail-missing';
  return null;
}

// 扫一个 root 下的两个面，返回 { bare:[], whitelisted:[], connected:n }
function scanRoot(root) {
  const bare = [];
  const whitelisted = [];
  const shapeBad = [];
  let connected = 0;
  const reasons = new Map(WHITELIST.map((w) => [w.file, String(w.why || '').trim()]));
  for (const rel of FACES) {
    const dir = path.join(root, rel);
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.js')); } catch (e) { continue; }
    for (const name of names) {
      const relFile = path.join(rel, name);
      const src = readIf(path.join(dir, name));
      if (src === null) continue;
      const shape = checkWiringShape(src, relFile);
      if (shape) shapeBad.push({ file: relFile, kind: shape });
      if (!CONNECT_RE.test(src)) continue;
      connected++;
      if (!CLEANUP_RE.test(src)) {
        const why = reasons.get(relFile);
        if (why) whitelisted.push({ file: relFile, why });
        else bare.push({ file: relFile });
      }
    }
  }
  // B3：白名单里指了已经不存在的文件 ⇒ 名单过期
  const staleEntries = [];
  for (const w of WHITELIST) {
    if (!fs.existsSync(path.join(root, w.file))) staleEntries.push(w.file);
  }
  // B2：理由为空 ⇒ 该条无效
  const reasonless = WHITELIST.filter((w) => !String(w.why || '').trim()).map((w) => w.file);
  return { bare, whitelisted, shapeBad, connected, staleEntries, reasonless };
}

// ---- 自检：假 root 夹具证明每条断言都能红（0918 定论：用探针下结论前先证明探针能红）----
function selftest() {
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcl-cleanup-'));
  const mk = (rel, body) => {
    const p = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body, 'utf8');
    return p;
  };
  const cases = [];
  const push = (name, cond, extra) => cases.push({ name, ok: !!cond, extra });

  try {
    // 夹具 A：裸奔脚本（连了浏览器、什么都不收）
    mk(path.join('工具脚本', 'bare-a.js'),
      "const pw=require('playwright');\n(async()=>{const b=await pw.chromium.connectOverCDP('http://127.0.0.1:9999');})();\n");
    // 夹具 B：连了浏览器**且**已接收尾（真实的多行闭尾形态）⇒ 不许误伤
    mk(path.join('工具脚本', 'wired-b.js'),
      "const pw=require('playwright');\nconst {withBrowserCleanup}=require('../../publish-pipeline/lib/browser-cleanup');\n"
      + "withBrowserCleanup(async (_x, api) => {\n  const b=await pw.chromium.connectOverCDP('http://127.0.0.1:9999');\n"
      + "  api.adopt(b, 9999);\n}, { port: 0 }).catch((e) => { process.exit(1); });\n");
    // 夹具 F：闭尾多写了一个 () —— withBrowserCleanup 返回 Promise，再 () 就是「调用 Promise」，
    // 脚本当场 TypeError 死在主流程之前；node --check 与 B1 都看不见（语法合法、引用也在）。0928 实跑抓到。
    mk(path.join('publish-pipeline', 'scripts', 'tail-bad-f.js'),
      "const {withBrowserCleanup}=require('../../lib/browser-cleanup');\n"
      + "withBrowserCleanup(async (_x, api) => {\n  const b=await require('playwright').chromium.connectOverCDP('http://127.0.0.1:9997');\n"
      + "}, { port: 0 })();\n");
    // 夹具 C：注释里提到 connectOverCDP 但没有调用形态 ⇒ 不许算连浏览器（geo_chrome 的误报回归）
    mk(path.join('工具脚本', 'comment-only-c.js'),
      "// 注意 Playwright 的 browser.close() 在 connectOverCDP 下只断连接不杀 Chrome\nmodule.exports={};\n");
    // 夹具 D：白名单命中（文件存在 + 有理由）
    mk(path.join('工具脚本', 'geo_chrome.js'),
      "function closeAllPages(){}\n// closeOverCDP\nconst x='connectOverCDP(';\n");
    // 夹具 E：**第二个扫描面**（publish-pipeline/scripts）里的裸奔脚本 ⇒ 证明两个面都真在扫
    mk(path.join('publish-pipeline', 'scripts', 'bare-e.js'),
      "const d=require('../../lib/driver');\nd.ensureChrome({port:9998,profileDir:'x'});\n");

    const r = scanRoot(tmp);
    const files = r.bare.map((x) => x.file);

    push('B1 裸奔脚本被判红', files.includes(path.join('工具脚本', 'bare-a.js')), files);
    push('B1 已接收尾的脚本不误伤', !files.includes(path.join('工具脚本', 'wired-b.js')), files);
    push('B1 只有注释提及的不算连浏览器', !files.includes(path.join('工具脚本', 'comment-only-c.js')), files);
    push('B1 第二个扫描面（publish-pipeline/scripts）同样在扫',
      files.includes(path.join('publish-pipeline', 'scripts', 'bare-e.js')), files);
    push('B1 白名单条目从裸奔名单里摘出去（进 whitelisted）',
      !files.includes(path.join('工具脚本', 'geo_chrome.js'))
      && r.whitelisted.some((w) => w.file === path.join('工具脚本', 'geo_chrome.js')), r.whitelisted);
    push('扫描面确实覆盖两个目录（connected 计数 >=4）', r.connected >= 4, r.connected);
    push('B4 闭尾多写 () 的接线被判红（tail-called）',
      r.shapeBad.some((x) => x.file === path.join('publish-pipeline', 'scripts', 'tail-bad-f.js') && x.kind === 'tail-called'),
      r.shapeBad);
    push('B4 正确闭尾（`}, { port })` + .catch）不误伤',
      !r.shapeBad.some((x) => x.file === path.join('工具脚本', 'wired-b.js')), r.shapeBad);

    // B3：白名单指向不存在的文件 ⇒ 能红
    const saved = WHITELIST.slice();
    WHITELIST.length = 0;
    WHITELIST.push({ file: path.join('工具脚本', 'ghost-does-not-exist.js'), why: '故意指向不存在的文件' });
    const r2 = scanRoot(tmp);
    push('B3 白名单条目指向已不存在的文件 ⇒ 判红',
      r2.staleEntries.length === 1, r2.staleEntries);

    // B2：理由为空 ⇒ 该条无效，脚本回到裸奔名单
    WHITELIST.length = 0;
    WHITELIST.push({ file: path.join('工具脚本', 'bare-a.js'), why: '   ' });
    const r3 = scanRoot(tmp);
    push('B2 白名单无理由 ⇒ 条目无效、脚本照常判红',
      r3.bare.some((x) => x.file === path.join('工具脚本', 'bare-a.js')), r3.bare);
    push('B2 白名单无理由 ⇒ reasonless 里点名',
      r3.reasonless.length === 1, r3.reasonless);

    WHITELIST.length = 0;
    saved.forEach((w) => WHITELIST.push(w));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }

  let bad = 0;
  for (const c of cases) { if (!c.ok) bad++; console.log((c.ok ? 'PASS ' : 'FAIL ') + c.name + '  —— ' + JSON.stringify(c.extra)); }
  console.log('\nselftest 汇总: ' + (cases.length - bad) + '/' + cases.length + (bad ? ' 有失败' : ' 全通过'));
  process.exit(bad ? 1 : 0);
}

function main() {
  if (SELFTEST) selftest();
  const r = scanRoot(WS_ROOT);
  const shapeBad = r.shapeBad || [];
  const configBad = r.staleEntries.length + r.reasonless.length + shapeBad.length;

  if (LIST || AS_JSON) {
    if (AS_JSON) {
      console.log(JSON.stringify({
        connected: r.connected, bare: r.bare.map((x) => x.file),
        shapeBad: shapeBad,
        whitelisted: r.whitelisted.map((w) => w.file), staleEntries: r.staleEntries, reasonless: r.reasonless,
      }, null, 2));
    } else {
      console.log('裸奔名单（连了浏览器但没有任何收尾引用）：' + r.bare.length + ' 个 / 连接面 ' + r.connected + ' 个');
      for (const x of r.bare) console.log('  ' + x.file);
      console.log('\n白名单（已登记理由）：' + r.whitelisted.length + ' 个');
      for (const w of r.whitelisted) console.log('  ' + w.file);
    }
  } else {
    console.log('== 独立浏览器脚本统一收尾门禁（B1~B4）==');
    console.log('连接面（调用形态命中 connectOverCDP(/ensureChrome(）: ' + r.connected + ' 个文件');
    console.log('白名单命中: ' + r.whitelisted.length + ' 个');
    for (const w of r.whitelisted) console.log('  ℹ ' + w.file + ' —— ' + w.why.slice(0, 60) + (w.why.length > 60 ? '…' : ''));
    if (r.bare.length) {
      console.log('\n❌ B1 裸奔脚本 ' + r.bare.length + ' 个（接了浏览器却既不关页面也不回收实例）：');
      for (const x of r.bare) console.log('   - ' + x.file);
      console.log('   修法：require publish-pipeline/lib/browser-cleanup.js 的 withBrowserCleanup(fn, {ctx|browser|port, log})');
      console.log('        纯只读、压根不建页面的进 WHITELIST 并写清「为什么不需要收尾」（无理由＝没登记）。');
    } else {
      console.log('✅ B1 无裸奔脚本');
    }
    if (shapeBad.length) {
      console.log('\n❌ B4 接线形态不对 ' + shapeBad.length + ' 个（node --check 与 B1 都看不出，只有真跑才炸）：');
      for (const x of shapeBad) {
        const why = x.kind === 'tail-called'
          ? '尾巴多了一个 ()：withBrowserCleanup(...) 返回 Promise，再 () 就是「调用 Promise」⇒ TypeError: not a function'
          : '有 withBrowserCleanup(async 开头，却找不到 `}, { port: ... });` 或 `}).catch(` 这种闭尾行';
        console.log('   - ' + x.file + ' —— ' + why);
      }
    } else {
      console.log('✅ B4 接线形态正确（闭尾没有多余的尾随调用）');
    }
    if (r.reasonless.length) {
      console.log('\n❌ B2 白名单条目没写理由 ' + r.reasonless.length + ' 个：');
      for (const f of r.reasonless) console.log('   - ' + f);
    }
    if (r.staleEntries.length) {
      console.log('\n❌ B3 白名单条目指向已不存在的文件 ' + r.staleEntries.length + ' 个（清单过期）：');
      for (const f of r.staleEntries) console.log('   - ' + f);
    }
  }

  const fail = r.bare.length + configBad;
  if (!LIST && !AS_JSON) console.log('\n' + (fail ? '❌' : '✅') + ' 门禁结论: 裸奔 ' + r.bare.length + ' / 名单问题 ' + configBad);
  process.exit(fail ? 1 : 0);
}

main();
