#!/usr/bin/env node
/**
 * scripts/check_doc_refs.js —— 「规则文档 ↔ 代码 ↔ 脚本」引用一致性门禁
 *
 * 为什么有这个脚本（0916 立）：AGENTS.md 的元规则说「规则必须可机器校验」，但此前只有
 * `check_style_sync.js` 覆盖了「平台写法」那一层。0916 全仓体检一次就抓出这些漂移——
 *   · 43 个脚本「规则里写着怎么用、其实只躺在 临时文件\」（而那目录不进整体包，换机即丢）
 *   · 别名表 6 个别名指向的目标里根本没有那个词（含 1 处指错了文件）
 *   · 接入平台的处数：AGENTS.md 写「七处」、selfcheck 注释写「五处」、实测 13 处
 *   · skill 名单里还写着早已改名的 example_b-geo-publish
 * 这些都不是「谁忘了做某事」，而是**同一事实写在多处、只有一处有校验**的必然结果。
 * 所以本脚本把这三层都钉住：凡是新增一处漂移，正确动作是**在这里补一条断言**。
 *
 * 用法：
 *   node publish-pipeline/scripts/check_doc_refs.js            # 检查工作空间
 *   node publish-pipeline/scripts/check_doc_refs.js --root <dir>  # 检查指定根（自测用）
 *   node publish-pipeline/scripts/check_doc_refs.js --selftest # 正反自测（反例＋正例夹具若干，**项数看打印、别抄进注释**）
 *
 * 检查面：
 *   A  脚本引用存在性（basename 级；含「长期脚本不得只在 临时文件\」）
 *   A2 **路径级**引用存在性——目录写错、文件名/扩展名写错（如 .json vs .jsonl）都拦；
 *      模块说明文件（模块 README / 使用说明 / 知识库 README）也在扫描面内，见 MODULE_DOCS
 *   A3 行号引用腐烂检测（`foo.js:999` 一旦超出该文件实际行数即报红）
 *   E  反向核对：工具脚本\ 与 publish-pipeline\scripts\ 里不得有零引用孤儿（宽限 7 天）
 *   B  别名表目标可达｜C 处数/skill 名单与代码一致｜D 「AGENTS.md「节名」」式引用可解析
 *   D2 「册名「节名」」指针逐字可达｜N2 手写数字断言（平台数 / 册数 / 写法册小节数）
 *
 * ⚠ 0922 扩面（一次描述漂移审计的结果）：此前只扫 AGENTS.md / 规范\*.md / skill 文档，
 *   且断言 A 只按 basename 找同名文件、只收脚本类扩展名 ⇒ **模块 README 与使用说明成了盲区**，
 *   实测 10 处过期描述全部落在那里（README 说 `platforms/_disabled/` 还在、使用说明列的配图
 *   文件夹只剩一半、知识库 README 漏登记整篇文档…）而门禁全绿。凡是「文档里写的东西」，
 *   正确动作都是**把它纳入扫描面**，而不是靠写文档的人记得回头改。
 *
 * ⚠ 不重复实现 check_style_sync.js 的「正本↔派生册↔生成侧」平台清单三层同步，那是它的事。
 *
 * ⚠ 解析不出任何引用时必须**报错退出**，不许静默当成「没有这项检查」——
 *   这是 check_style_sync.js 第一版踩过的坑（见 AGENTS.md「各平台写法规范」节）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
// 1106：介质路径现读门要从 git config 取真值（与 push_git_backup / usb_full_refresh 同一来源）
const { execFileSync } = require('child_process');
// C3 的登记判据与 check_skill_roster.js 的 R2 同源（唯一实现＝lib/skill-roster.js）
const { agentsRosterSegment } = require('../lib/skill-roster');
// 1103：AGENTS 命令引用体检与册首卡的命令失真闸门共用同一份解析判据（唯一实现，抄两份必漂）。
const { missingCommands } = require('../lib/card-commands');

const argv = process.argv.slice(2);
const argOf = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const WS = path.resolve(argOf('--root') || path.join(__dirname, '..', '..'));
const SELFTEST = argv.includes('--selftest');

// ---------------------------------------------------------------- 接线处清单（唯一正本）
// 接入一个新平台要动的地方。**这份清单是处数的唯一来源**：AGENTS.md 里那个数字由
// 本脚本的 WIRING.length 断言，别再手写（0916 之前手写的数字已经落后了两轮）。
// perPlatform=true 表示「该文件里应当能找到这个平台的痕迹」，只做报告、不作硬失败
// （个别平台天然不在某些表里，硬失败会天天假红）。
const WIRING = [
  { id: '适配器', file: 'publish-pipeline/platforms/<key>.v4.js', perPlatform: true, pattern: /^__PLATFORM_FILE__$/ },
  { id: '管线配置', file: 'publish-pipeline/config.json', perPlatform: true },
  { id: '授权平台表', file: 'publish-pipeline/auth-manager/platforms.js', perPlatform: true },
  { id: '凭证 Cookie 绑定', file: 'publish-pipeline/auth-manager/auth-cookies.json', perPlatform: true },
  { id: '9876 前端名单', file: 'publish-pipeline/auth-manager/public/index-unified.html', perPlatform: true },
  { id: '生成侧口径映射', file: 'publish-pipeline/lib/spec-book.js', perPlatform: true },
  { id: 'md2batch 平台映射', file: 'publish-pipeline/scripts/md2batch.py', perPlatform: true },
  { id: '后台地址表', file: 'publish-pipeline/scripts/backend-urls.js', perPlatform: true },
  { id: '链接汇总推导', file: 'publish-pipeline/scripts/collect_links.py', perPlatform: true },
  { id: '访客可读性判定', file: 'publish-pipeline/scripts/verify_guest_visibility.js', perPlatform: true },
  { id: '写法正本', file: '规范/各平台写法规范.md', perPlatform: false },
  { id: '核心规则', file: 'AGENTS.md', perPlatform: false },
  { id: '运维参考册', file: '规范/发布管线运维.md', perPlatform: false },
];
const WIRING_COUNT = WIRING.length;

// 规范册的规则文字里现在写的是这个中文数（改 WIRING 时两处一起改，断言会逼你对齐）
const WIRING_COUNT_CN = '十三处';

// 索引工作空间的文件名。**必须含 _archive**：规则文档会正当地引用「已归档的脚本」
// （如 `_archive/202609/scripts/update-shunqi-prod-0907.js`），不索引就会把它们误报成悬空引用。
const SKIP_DIRS = new Set(['profiles', 'node_modules', 'runtime', 'chrome-win64', 'out', '__pycache__']);

// ---------------------------------------------------------------- 基础工具
// 0922 新增：**模块说明文件**也纳入扫描面。
// 为什么：本脚本此前只扫 AGENTS.md / 规范\*.md / skill 文档，于是模块 README 与使用说明
//   成了「描述漂移」的法外之地——0922 审计实测 10 处过期描述全部落在这一个盲区里
//   （README 说 `platforms/_disabled/` 还在、企业配图使用说明列的文件夹只剩一半、
//   知识库 README 漏登记整篇文档、auth-manager README 让人双击一个不存在的 bat…），
//   而门禁一路全绿。**新增说明文件时记得往这里加一条**，否则它又回到盲区。
const MODULE_DOCS = [
  // 1214：仓根项目地图（入口表、源码/运行态分层、改动→验证矩阵）纳入扫描面。
  'README.md',
  'publish-pipeline/README.md',
  'publish-pipeline/auth-manager/README.md',
  // 0922：这个目录的**孤儿脚本登记面**（断言 E 找的就是它）。漏了它，本文件的 A/A2 就会
  // 对一份 6.8 KB 的说明文件不闻不问——而它自己的头注刚写着「新增说明文件时记得加进来」。
  'publish-pipeline/scripts/README.md',
  '工具脚本/README.md',
  // 1009：OpenCode U 盘包「公司形态」（setup.ps1 -Company）的说明件；漏登记＝描述漂移盲区
  '工具脚本/opencode-package/deploy/company-form/README.md',
  '企业配图/使用说明.md',
  // 1016：U 盘/暂存位**介质根**的总入口说明（部署件由 usb_full_refresh.ps1 每轮从这份正本重铺）。
  // 不登记＝门禁看不见它，介质上那份漂成旧版没人知道——正是这篇自己反对的那件事。
  '产物库/文档/U盘交接介质-目录总入口说明-20261016.md',
  '.workbuddy/zcode-backup/README.md',
  // 1130：hub 模块 README 纳入扫描面（此前 hub 文档是描述漂移盲区）。
  'publish-pipeline/hub/README.md',
  // 1202：共享 contracts 包说明（新增模块说明必须登记，否则又是描述漂移盲区）。
  'publish-pipeline/contracts/README.md',
  // 1202：机器侧授权服务壳说明（新增模块说明必须登记）。
  'publish-pipeline/auth-service/README.md',
];
// 形如 <父目录>/<子目录>/README.md 的说明文件（知识库、sites 下每个站点各一份）
const MODULE_DOC_DIRS = ['知识库', 'publish-pipeline/sites', 'publish-pipeline/tasks', 'publish-pipeline/plugins'];

function ruleDocs(root) {
  const out = [];
  const add = (rel) => {
    const p = path.join(root, rel.replace(/\//g, path.sep));
    try { if (fs.statSync(p).isFile()) out.push(p); } catch (e) { /* 不存在就不扫（新机可能没这份文档） */ }
  };
  const ag = path.join(root, 'AGENTS.md');
  if (fs.existsSync(ag)) out.push(ag);
  // ⚠ 1201 递归化：旧写法只 `readdirSync(规范)` 取顶层 .md，于是 `规范/经验正本/*.md` 这类**二级分册整个不在引用面里**——
  //   册内点名的脚本路径漂了不会红（与 check_book_toc.js 1102 F4 同一形状：少一个扫描面＝静默失效）。
  const pd = path.join(root, '规范');
  if (fs.existsSync(pd)) {
    (function walkSpec(dir, rel) {
      let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const e of ents) {
        if (e.isDirectory()) { if (!/node_modules|_archive|_归档/.test(e.name)) walkSpec(path.join(dir, e.name), rel + e.name + '/'); continue; }
        if (e.name.endsWith('.md')) add(rel + e.name);
      }
    })(pd, '规范/');
  }
  const sk = path.join(root, '.workbuddy', 'skills');
  if (fs.existsSync(sk)) {
    for (const s of fs.readdirSync(sk)) {
      for (const sub of ['', 'references']) {
        const d = path.join(sk, s, sub);
        if (!fs.existsSync(d)) continue;
        for (const f of fs.readdirSync(d)) if (f.endsWith('.md')) out.push(path.join(d, f));
      }
    }
  }
  MODULE_DOCS.forEach(add);
  for (const parent of MODULE_DOC_DIRS) {
    const d = path.join(root, parent.replace(/\//g, path.sep));
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) if (e.isDirectory()) add(parent + '/' + e.name + '/README.md');
  }
  return out;
}

// 文档的「解析基址」：同一份文档里的相对路径可能相对文档自身、相对所属 skill 根、
// 相对工作空间根、或相对某个模块目录（模块内脚本习惯写成 `lib/helpers.js`、
// `references/x.md`、`public/index.html`）。0922 前断言 A 只按 basename 全仓找同名文件，
// 于是「目录写错」它一律看不见。
const SKILL_DIRS = new Map();
function skillDirs(root) {
  if (!SKILL_DIRS.has(root)) {
    const out = [];
    const sk = path.join(root, '.workbuddy', 'skills');
    try {
      for (const d of fs.readdirSync(sk, { withFileTypes: true })) if (d.isDirectory()) out.push(path.join(sk, d.name));
    } catch (e) { /* 没有 skills 目录 */ }
    SKILL_DIRS.set(root, out);
  }
  return SKILL_DIRS.get(root);
}

function docBases(root, doc) {
  const bases = [path.dirname(doc)];
  const rel = path.relative(root, doc).replace(/\\/g, '/');
  const m = rel.match(/^\.workbuddy\/skills\/([^/]+)\//);
  if (m) bases.push(path.join(root, '.workbuddy', 'skills', m[1]));
  // 规则册里常写「geo-article-publish/references/x.md」或只写 `references/x.md`，
  // 所以 skills 父目录与每个 skill 根都要当基址。
  bases.push(path.join(root, '.workbuddy', 'skills'));
  bases.push(...skillDirs(root));
  bases.push(root, path.join(root, 'publish-pipeline'), path.join(root, 'publish-pipeline', 'auth-manager'),
    path.join(root, 'publish-pipeline', 'sites', 'official-site'));
  return bases;
}

// 某个不可解析的引用，若它的**文件名**在 _archive\ 里存在，说明这是「已归档」的正当引用
// （与断言 A 对已归档脚本的处理一致：正文里写明归档路径即可，不算漂移）。
const ARCHIVE_NAMES = new Map();
function archiveHas(root, basename) {
  if (!ARCHIVE_NAMES.has(root)) {
    const set = new Set();
    (function walk(dir) {
      let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const e of ents) {
        if (e.isDirectory()) walk(path.join(dir, e.name));
        else set.add(e.name);
      }
    })(path.join(root, '_archive'));
    ARCHIVE_NAMES.set(root, set);
  }
  return ARCHIVE_NAMES.get(root).has(basename);
}

// 1101 起 产物库/文档 按 企业/YYYY-MM 分层（archive_products.py）、产物库/图片 按类型分层
// （archive_images.py）。历史文档仍写平铺路径，这里建一张「文件名 → 实际路径」索引做回退解析。
// 两个库一起建：图片也常被规则册/交接文档按路径点名（如顺企默认封面、示例企业B档期证据图）。
// 深度限 3（企业/月份/文件），免得把批次目录的深层同名件也捞进来（同名时保留先到的那份）。
const PRODUCTS_INDEX = new Map();
function productsIndex(root) {
  if (!PRODUCTS_INDEX.has(root)) {
    const idx = new Map();
    for (const sub of [path.join('产物库', '文档'), path.join('产物库', '图片')]) {
      (function walk(dir, depth) {
        if (depth > 3) return;
        let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const e of ents) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walk(p, depth + 1);
          else if (!idx.has(e.name)) idx.set(e.name, p);
        }
      })(path.join(root, sub), 0);
    }
    PRODUCTS_INDEX.set(root, idx);
  }
  return PRODUCTS_INDEX.get(root);
}

function indexWorkspace(root) {
  const byName = new Map();
  (function walk(dir) {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name)); }
      else {
        if (!byName.has(e.name)) byName.set(e.name, []);
        byName.get(e.name).push(path.relative(root, path.join(dir, e.name)).replace(/\\/g, '/'));
      }
    }
  })(root);
  return byName;
}

// 断言 A：规则文档里的脚本引用必须真实存在；且长期脚本不得只存在于 临时文件\
const SCRIPT_RE = /(?:scripts[\\/]|工具脚本[\\/]|临时文件[\\/])([A-Za-z0-9_\-.]+\.(?:js|py|ps1|bat))\b/g;

// ---------------------------------------------------------------- 断言 A2｜A3（0922 新增）
// A2 **按路径**校验文档里的文件引用。为什么必须有：断言 A 拿的是 basename
//   （`index.get(name)` 按文件名全仓找同名文件），所以「目录写错」它看不见；而它只收
//   js|py|ps1|bat，所以 `.md/.json/.docx` 这类引用它压根不收。两处叠加的后果很实在：
//   模块 README 里的过期描述、AGENTS.md 写 `references/media-plan.json`（真身在 skill 下，
//   从工作空间根解析不到）——旧门禁一路全绿，一个都拦不住。
//   本断言按多个基址逐个试（见 docBases），全不中才算悬空。
//   ⚠ 扩展名后面必须带 (?![A-Za-z0-9])：否则 `publish-feed.jsonl` 会被截成 `publish-feed.json`
//     报出一堆假警报（0922 首跑真踩过——这条正是被自己的假警报教出来的）。
//   ⚠ 宁可少报也别造假警报：占位符（<平台>/NN）、网络地址、以 临时文件/ 或 out/ 开头
//     （运行时产物，本来就可能还不存在）一律跳过；同一路径只报一次。
const PATH_EXT = 'jsonl|json|xlsx|docx|yaml|yml|sqlite|html|ps1|bat|md|txt|py|js|css';
// ⚠ 两条必须的边界规则（0922 实测踩过）：
//   ①扩展名后要有 (?![A-Za-z0-9])——否则 `publish-feed.jsonl` 会被截成 `publish-feed.json`
//     （长短扩展名并存时尤其危险），`_tkinter.pyd` 会被截成 `_tkinter.py`，全是假警报；
//   ②占位符不要用 \b——`YYYYMMDD.md`、`batchNN.json` 后面紧跟的是字母，\b 判不成立，
//     于是本该跳过的模板路径被当成悬空引用报了出来。
const PATH_TOKEN_RE = new RegExp(
  '([A-Za-z0-9_\\-./\\\\\\u4e00-\\u9fa5]+[\\\\/][A-Za-z0-9_\\-\\u4e00-\\u9fa5.]*\\.(?:' + PATH_EXT + ')(?![A-Za-z0-9]))', 'g');
const PATH_PLACEHOLDER = /[<>*]|\.\.\.|YYYY|MMDD|NN|XX|xxx|yyy|zzz|占位|待填/;
const PATH_URLISH = /^(?:[A-Za-z0-9-]+\.)+(?:com|cn|net|org|io|gov|edu)(?:\.cn)?\//i;
// 运行时产物目录：引用的文件要跑过一次才存在，不是漂移。
// ⚠ 两种写法都要认：全路径（publish-pipeline/input/…）与模块内相对写法（input/…、auth-state/…）。
// 1008 加 `runtime/pandoc`：便携 pandoc 是**装过一次才存在**的第三方发行版目录，且 `runtime/*` 整条不进 git
//   （只有 `!runtime/*.js` 反向放行），而 `runtime\pandoc\reference-cjk.docx` 那份参考件按设计就得用
//   `工具脚本\make_pandoc_cjk_reference.py` 在目标机现场重建（口径见 规范/发布打包与迁移.md 的 runtime 行与
//   工具脚本/README「格式转换」行——两处都明写了"本机没 pandoc 时用兜底""换机后这个参考件必缺"）。
//   所以它不是文档漂移，与下面 PATH_OUTSIDE 里 `DLLs|Lib|…`「runtime 里发行版的内部子目录」是同一条理由。
//   ⚠ 只放行 `runtime/pandoc/`，不放行整个 `runtime/`——`runtime/selfcheck.js` 这类仓内件照旧要能被查到。
const PATH_RUNTIME_PREFIX = /^(?:临时文件|input|out|profiles|auth-state|runtime\/pandoc|publish-pipeline\/(?:out|input|profiles|auth-state|auth-manager\/auth-state))\//;
// 文档里**正当出现**的工作空间之外的位置。这些路径本来就不该在仓内解析得到，
// 列出来是为了不把它们误报成漂移。照 check_hardcoded_root.js 的 WHITELIST 惯例：
// **每条都要有理由、逐条打印，不许静默放过**。
const PATH_OUTSIDE = [
  { re: /^桌面[\\/]/, why: '用户桌面上的素材（AGENTS.md 明写「桌面那份不在整体包里，取不到」）' },
  // 0924（ZCode 卸载）实测记录，免得后面又往这里加**永不生效**的条目：
  //   **盘符绝对路径与点开头目录根本到不了这张表**——`C:\Users\…\a.md` 在采集阶段就被上一行的
  //   prev 边界剔掉（前面是 `\`/`:`/`/` 视为"网络地址或绝对路径的后半截"），
  //   `.zcode/config.json`、`%APPDATA%\com.qoder…\main.sqlite` 则被下面第 265 行的「枚举写法」形态过滤
  //   拦掉（`.zcode` / `com.qoder.app.stable` 末段看着像带扩展名）。
  //   ⇒ 本表只对**斜杠形式的仓外相对路径**有意义（如 `桌面/…`、`Lib/…`）。宿主库外路径的说明文字照写不误，
  //   只是不需要在这里挂豁免；挂了的后果是"以为豁免生效"，等真出现斜杠形式时反而漏判。
  { re: /^\.zcode[\\/]/, why: '已归档宿主（ZCode 0924 卸载）的旧目录，历史引用照旧放行' },
  { re: /^(?:DLLs|Lib|Doc|tcl|templates|registry)[\\/]/, why: 'runtime 里 python/libreoffice 发行版的内部子目录，属第三方发行版' },
];
// 少数引用**形态上像路径、其实不是一条路径**（枚举写法、约定示例、用户已移出工作空间的位置）。
// 与 PATH_OUTSIDE 同规矩：逐条写明理由、逐条打印，不许静默放过。加一条前先问「它真的不是漂移吗」。
const PATH_REF_ALLOW = [
  // 1202：示例企业D机回传的 README 里引用了 1123 试水记录，公司机没有这份客户机证据（产物库按企业/月份分层后也未随包回流）；
  //   保留为历史指针，避免把客户机 README 的逐字回传改写成第二份口径。
  { re: /^产物库\/文档\/示例企业D-知乎回答试水-20261123\.md$/, why: '示例企业D机 1123 试水记录（客户机证据），公司机无此产物；README 回传原文保留' },
  { re: /^start\/stop-auth-manager\.bat$/, why: '「起/停两个 bat」的枚举写法——两个文件都真实存在于 publish-pipeline\\ 根' },
  { re: /^profiles\/auth-state\/input\/out\/node_modules\/progress\.json$/, why: '「禁覆盖的这几个目录 + 还有 progress.json」的简写，不是一条真实路径' },
  { re: /^知识库\/示例品牌大数据知识库\//, why: 'AGENTS.md 明写这三家知识库是用户主动移出工作空间的，本地确无副本可指' },
  { re: /^references\/示例企业B\.md$/, why: 'skill 文档里「中文名也可这样命名」的约定示例，不是现存文件（现役是 example_b.md）' },
  // 1014：瘦身册「规则正文不许只写在会被删的地方」那条**列举禁止落点**时写的 `_原件/`，是位置名、不是产物指针。
  //   原先靠 _archive 里一份同名占件满足引用；1014 超期归档清除后它会一直悬空 ⇒ 按「示例位置」豁免（与上面几条 skill 示例同性质）。
  { re: /^_原件\/README\.md$/, why: '瘦身册禁止落点清单里的位置名，不是指向真实产物的引用' },
  // 1014 超期归档清除：以下路径的原件已永久删除，文档句里保留是历史取证（同 RETIRED_ARCHIVE_REFS 的理由）。
  { re: /^_archive\/202609\/scripts\/update-shunqi-prod-0907\.js$/, why: '0907 实测件，1014 超期清除；正文已标注原件已无' },
  { re: /^工具脚本\/geo_login_v8_0911\.js$/, why: '0913 诊断件，先迁 _archive 后于 1014 超期清除；正文已标注' },
  { re: /^scripts\/migrate-(export|import)\.js$/, why: '0908 因 DPAPI 跨机作废、1014 超期清除；auth-manager README 已标注为存档步骤' },
  { re: /^_archive\/202609\/arch-fix-20260916\/回滚\.md$/, why: '0916 搬库回滚说明，1014 超期清除；回退改走 git revert（工具脚本 README 已标注）' },
  { re: /^lib\/stealth\.js$/, why: '0910 审计移除的反检测件，先迁 _archive/202609/dead-code-0910、1014 超期清除；运维册那句只作取证' },
  { re: /^probe\/src\/a\.txt$/, why: 'skill windows-gitbash-scripting-traps 里让 AI 现建的临时探测样本，命令自带 mkdir，不该存在于仓库' },
  // 1023：同上 skill 新增 §7（起常驻服务的命令进了管道就永不返回）里的夹具路径——`$FIX` 由 `mkdir -p "$TEMP/pipe-fix"` 现建，
  //   是一次性复现件、按设计不入库；与上一条同性质（代码块里的配方路径，不是产物指针）。
  { re: /^FIX\//, why: '同上 skill §7 夹具的 shell 变量派生路径（$FIX＝$TEMP/pipe-fix，命令自带 mkdir），一次性复现件、不入库' },
  { re: /^中文目录\/文件\.txt$/, why: '同上 skill 的实测复现示例（证明中文路径进 argv 是好的），刻意用中文占位，不是真实文件' },
  // 0925：skill `recover-gitignored-archive` 整篇讲的就是「引用指向已消失文件」，它的示例路径**必须**不存在；
  // 该 skill 从用户级搬进仓内后才进本脚本扫描面，这两处随之冒出来（搬进来前根本扫不到）。
  { re: /^_archive\/202609\/zcode-retired-20260924\//, why: 'skill recover-gitignored-archive 的反例：该归档位本身是 gitignored 的，"归档＝没归档"正是那一节要证明的结论，路径本就不该存在' },
  { re: /^publish-pipeline\/lib\/definitely-never-existed-xyz\.js$/, why: '同上 skill Verification 表第 3 条：刻意造的假路径，用来证明"必须能红"的探针真的会返回 0 行' },
  // 0929 HTTP 通道：规范册引用的共享位运行时标记（发布器写、sync 经 GET /dl/cli/LATEST.txt 读），本体在 D:/path/to/ops-share\deploy\cli\，设计上不进仓。
  { re: /^cli\/LATEST\.txt$/, why: '共享位运行时版本标记，不在工作空间内（见 规范/发布打包与迁移.md「内网客户机双向更新通道」条）' },
  // 1130：hub README 纳入扫描面后冒出的占位/运行时路径（本体在目标机受限目录，设计上不进仓）。
  { re: /^secure\/path\/(worker|example_a-worker)\.json$/, why: 'hub README 的 --state 占位示例（/secure/path/…），指目标机受限 worker state 文件，不进仓' },
  { re: /^secrets\/initial-admin\.json$/, why: 'hub README 指本机受限目录 C:\\path\\to\\PublishCenter\\Hub\\secrets\\initial-admin.json（一次性密码，不进仓/不进日志）' },
  // 1009：opencode-package 的 company-form\README.md 通篇讲的是 **U 盘包/目标根里的路径**
  //（setup.ps1 -Company 装完的形态：<目标根>\config\…、<U盘包>\docs\…），本体在包里不在仓内，
  // 按工作空间基址找不到属预期；包内正本＝工具脚本\opencode-package\docs\MANIFEST.txt。
  { re: /^config\/(agents\/geo-reviewer\.md|commands\/配图\.md)$/, why: '公司形态说明件里的目标根相对路径（U 盘包内文件），本体在包里不在仓内' },
  { re: /^docs\/MANIFEST\.txt$/, why: '同上：U 盘包内 docs\MANIFEST.txt；仓内正本在 工具脚本/opencode-package/docs/MANIFEST.txt' },
  { re: /^deploy\/set-opencode-keys\.bat$/, why: '公司形态说明件里的包根相对路径（三把 key 上机入口），本体在 U 盘包 deploy\ 里不在仓内；仓内正本＝工具脚本/opencode-package/deploy/set-opencode-keys.bat' },
  // 1017：U 盘交接正本（产物库/文档/U盘交接介质-目录总入口说明-20261016.md）引的 `_meta\build-migration.ps1`
  //   是 OpenChamber 迁移包那一格内的打包工具（随包在 tools\OpenChamber迁移包-公司机\_meta\，1109 起母本改名；外部机专用包另见 tools\OpenChamber迁移包-外部机），本体在介质上、不在仓内。
  //   与上面几条「公司形态说明件里的包根相对路径」同性质；正本随包，改内容在包内 _meta\ 改。
  { re: /^_meta\/build-migration\.ps1$/, why: 'U 盘格内打包工具（OpenChamber 迁移包 _meta\），本体随包在介质上不在仓内' },
  // 1017：知识库/示例企业D知识库/README.md 那句引的是 1014 归档的一次性脚本——正文自己写明
  //   「原件不在 git、要从 git 历史取回」并给了 git log --diff-filter=D / git show 的检索命令，
  //   属历史取证，按上面 _archive 那一类的规矩放行（不是漂移）。
  { re: /^工具脚本\/gen_ld_terms_focus_1012\.py$/, why: '1014 归档的一次性脚本（正文已标注原件不在库并给出 git 取回命令），引用作历史取证' },
  // 1017：skill `industry-geo-article-generator` 按用户令整目录退役删除（仓内正本 + `.agents\skills` 联接位一并消失）。
  //   各平台写法规范册那句记的是 0915 改动位置（7 处之一），正文已标注「该 skill 1017 整目录退役、落点已不存在」；
  //   与上面 _archive 那几条同性质＝历史取证，不是漂移。
  { re: /^industry-geo-article-generator\/references\/company_info_template\.md$/, why: '1017 用户令退役该 skill（整目录删），各平台写法规范册那句是 0915 改动位置的历史取证（正文已标注）' },
  // 1031：发布打包册「apply 的 keep-overlay」那条写 `_geo-hotfix/state.json` —— 它是 `pull_geo_hotfix.ps1`
  //   在**跑过拉取的那台机**上生成的运行时状态（本机没跑过，仓内本来就没有），不是产物指针；
  //   正文讲的是它的读写协议（builtAt + 逐文件 sha256），写全路径反而会把「哪台机」写死在文档里。
  { re: /^_geo-hotfix\/state\.json$/, why: '跑过 pull_geo_hotfix 的机器上的运行时状态文件（builtAt + sha256），仓内无副本；正文讲读写协议而非指向产物' },
  // 1207：客户机规则一致性只看两份运行时清单/状态，本体在共享位与客户机本地，设计上不进仓：
  //   specs/manifest.txt 由 publish_specs.ps1 写到 <ShareRoot>\specs\（发版时 release_pipeline.py 同号发布）；_rules/rules-state.json 由
  //   pull_rules.ps1 写到客户机工作空间根（随 wb_up 回传），都是「哪台机/共享位」的运行时件。
  { re: /^specs\/manifest\.txt$/, why: '共享位 specs 清单（publish_specs.ps1 写 <ShareRoot>\\specs\\），运行时件不进仓' },
  { re: /^_rules\/rules-state\.json$/, why: '客户机规则一致性状态（pull_rules.ps1 --write-state 落工作空间根，wb_up 回传），运行时件不进仓' },
  { re: /^_rules\/file-inventory\.json$/, why: '客户机文件清单/差异包基线（check_rule_consistency.py --write-inventory 落工作空间根，wb_up 回传），运行时件不进仓' },
  { re: /^_hotfix\/state\.json$/, why: '手工直推外部机的热修登记状态（register_external_hotfix.py 写工作空间根），运行时件不进仓' },
  { re: /^_rules\/last_pull\.json$/, why: '客户机上一次成功拉取的规则清单版本/builtAt（pull_rules.ps1 写工作空间根），清单级防降级的本地基线；运行时件不进仓' },
  // 1106：`tools\OpenCodePackage` 那格（介质/暂存位上的历史件，不在仓内）的格内相对路径——
  //   1106 删 D 侧暂存格时把它带凭据的那件写进两处正本（rootDoc 格子表行、发布打包册 1106 条），
  //   本体从来只在介质与暂存位的格内，按工作空间基址找不到属预期；与上面「公司形态说明件里的包根相对路径」同性质。
  { re: /^_backup\/opencode-config-backup-20261011\/service\.json$/, why: 'OpenCodePackage 格内路径（介质/暂存位的历史件，1106 起仓外仅存介质那份且不含此件），不是仓内产物指针' },
  // 1111 改名后收尾：客户机最小集不带公司机历史正本。照本文件既有惯例逐条列名、逐条写明理由，
  // **不写通配**（新出现的路径仍会 fail-closed 判红）；清单见 D:\rename-assets-1111\示例企业D机-资产取件清单-20261111.md §2。
  // 真缺的 7 件（rules-bundle / section-aliases / check_image_labels / 企业配图* / 站点活配置）**故意不豁免**，留在门禁里驱动取件。
  { re: /^产物库\/文档\/AGENTS-30KB收敛-原文快照-20260924\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/发布中枢-迁移交接-Agent提示词-20260920\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/MeshCentral局域网监控墙-部署运维通用经验-20260928\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/MeshCentral-U盘交接包说明-20261013\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/发布中心-30客户扩容-公司机复核订正-20260922\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业A-示例企业D客户机部署执行手册-20260929\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业A-内网客户机规模化汇总方案-20260929\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/发布中心-图文配图与发布打包经验总结-20260902\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^导出整体包\/注意事项\.docx$/, why: "整体包内随包导出的说明件，本体在包里不在仓内" },
  { re: /^产物库\/文档\/发布中心-runtime离线依赖与零下载迁移-20260907\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/发布中心-30客户扩容-文件级施工清单-20260921\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/Agent记忆库-归档-20261029\/project-opencode-context-trim-plugin-20260929\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/工作空间-git提交约定-20260917\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/U盘交接介质-目录总入口说明-20261016\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/工作空间瘦身-20261009\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/GEO后台成稿\/limit_words_report\.txt$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/发布中心-CDP端口404竞态修复-20260903\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^\.publishing$/, why: "平台登录态运行时标记（profiles 下按平台生成），不是仓内产物指针" },
  { re: /^产物库\/文档\/发布中心-CDP端口企业x平台与登录态持久性判定-20260915\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业A-头条公开状态体检-20260917\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/发布中心-B站专栏与顺企网图文风格指南-20260905\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/发布中心-抖音快手微博图文接入调研与实现方案-20260909\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/发布中心-视频号图文发布调研与实现方案-20260912\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/发布管线-沙箱execSync管道故障与CRLF回填缺陷-20260924\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/发布中心-平行工作空间隔离-方案-20260922\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/OpenCode定时发布通道-落地与验证-20260926\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/Agent记忆库\/reference-meshcentral-ids\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^deploy\/inbox$/, why: "客户机本地队列／回执位（wbops 与 inbox-out），公司机侧不存在属正常" },
  { re: /^产物库\/文档\/示例企业A机-部署完成与登录指引-20261030\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/OpenCode-千问TokenPlan-429限流-判读与对策-20260923\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^知识库\/示例企业A知识库\/01-百度百科模板\.md$/, why: "公司机知识库正本（用户主动移出／未下发），客户机按最小集不带；取回后删本条" },
  { re: /^知识库\/示例企业A知识库\/README\.md$/, why: "公司机知识库正本（用户主动移出／未下发），客户机按最小集不带；取回后删本条" },
  { re: /^知识库\/示例企业A知识库\/03-企业AI知识库\.md$/, why: "公司机知识库正本（用户主动移出／未下发），客户机按最小集不带；取回后删本条" },
  { re: /^产物库\/文档\/示例企业A顺企-老板体对照与改写口径-20261031\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/工作空间瘦身脚本-0917优化与验证-20260917\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^知识库\/示例企业B演唱会知识库\/01-艺人档案与核心口径\.md$/, why: "公司机知识库正本（用户主动移出／未下发），客户机按最小集不带；取回后删本条" },
  { re: /^产物库\/文档\/示例企业B-公众号阅读量归因-20260923\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^知识库\/示例企业B演唱会知识库\/07-公众号示例企业B内容库\.md$/, why: "公司机知识库正本（用户主动移出／未下发），客户机按最小集不带；取回后删本条" },
  { re: /^产物库\/文档\/示例企业B-官媒90天选题排期-20260911\.json$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^知识库\/示例企业B演唱会知识库\/08-官媒稿件写作规范\.md$/, why: "公司机知识库正本（用户主动移出／未下发），客户机按最小集不带；取回后删本条" },
  { re: /^产物库\/文档\/示例企业B-官媒每日25篇3个月产能方案-20260911\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业B-官媒90天选题排期-20261020\.json$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业B-媒体发布映射-20260915\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业B-每日发布结果-20260924\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^references\/geo_accounts\.json$/, why: "skill 文档里的命名约定示例，不是现存文件" },
  { re: /^产物库\/文档\/示例企业D-配图库标签表与选图规则-20261009\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-媒体发布映射-20260929\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-媒体发布映射-20261008\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-媒体发布映射-20261009\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-GEO监测问题待删清单-20261021\.txt$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-监测问题可用选题池-20261021\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-GEO监测问题-非选商类候选清单-20261031\.xlsx$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-GEO监测问题清单现行11865条-20261102\.txt$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-GEO监测问题-待删清单-20261102b\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-每日发布结果-20260929\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-客户机GEO热修使用说明-20261008\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/GEO后台成稿\/示例企业D-GEO后台成稿-20261008\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/GEO后台成稿\/示例企业D-GEO后台成稿-20261009\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-每日发布结果-20261009\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/GEO监测问题治理与配图观感-通用经验-20261021\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业B-媒体发布映射-20260914\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业F-GEO监测问题3000条-20261030\.txt$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^知识库\/示例企业A知识库\/raw\/示例企业AGEO监测问题\.docx$/, why: "公司机知识库正本（用户主动移出／未下发），客户机按最小集不带；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-GEO监测问题词清单现行5630条-20260927\.txt$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-GEO监测问题词剔除清单1370条-20260927\.txt$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/浏览器脚本统一收尾-20260928\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/发布中心-平行工作空间隔离-步0与M3-实施记录-20260922\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^_archive\/202609\/pipe-scripts-triage-0922\/归档说明\.md$/, why: "1014 超期归档清除后的历史取证位，正文已标注原件已无" },
  { re: /^产物库\/文档\/示例企业D-服务案例配图清单-20260920\.json$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-服务案例配图说明清单-20260920\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/opencode-dcp-归档-20260925\/README\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-GEO监测问题词清单2000条-20260920\.txt$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-GEO监测问题词清单5000条-20260924\.txt$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-GEO监测问题审核表7000条-20260927\.xlsx$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-顺企网模板配置与首发记录-20260924\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/示例企业D-百度百科首版提交稿-20260927\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
  { re: /^产物库\/文档\/opencode上下文裁剪插件-设计-20260929\.md$/, why: "公司机历史文档正本，示例企业D客户机按最小集不带（见 D:\\rename-assets-1111\\示例企业D机-资产取件清单-20261111.md §2）；取回后删本条" },
];

function checkPathRefs(root, docs, issues, notes, stats) {
  let hits = 0;
  const bad = [], allowed = [], archived = [], productFallback = [];
  for (const doc of docs) {
    const rel = path.relative(root, doc).replace(/\\/g, '/');
    const bases = docBases(root, doc);
    const lines = fs.readFileSync(doc, 'utf8').split(/\r?\n/);
    lines.forEach((ln, i) => {
      PATH_TOKEN_RE.lastIndex = 0;
      let m;
      while ((m = PATH_TOKEN_RE.exec(ln)) !== null) {
        const prev = m.index === 0 ? '' : ln[m.index - 1];
        // 必须从一个真实边界起算（否则中文正文里「见规范/x.md」会把「见」并进路径）；
        // 前面是 / \ : 的说明它是网络地址或盘符绝对路径的后半截，也不是仓内相对路径。
        if (/[A-Za-z0-9_\u4e00-\u9fa5/\\:]/.test(prev)) continue;
        const raw = m[1];
        if (PATH_PLACEHOLDER.test(raw) || PATH_URLISH.test(raw)) continue;
        const cand = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
        if (cand.length < 4 || !cand.includes('/') || PATH_RUNTIME_PREFIX.test(cand)) continue;
        if (PATH_OUTSIDE.some((o) => o.re.test(cand))) continue;
        // 形态过滤：只认「除末段外每段都不带扩展名」的引用。`index.js/generate.js/x.js`、
        // `.py/.js/.ps1/.bat`、`driver.js/server.js` 这类**枚举写法**不是路径，
        // 报出来只会淹掉真问题（0922 首跑实测：64 条里一大半是这一类）。
        const segs = cand.split('/');
        if (segs.slice(0, -1).some((s) => /\.[A-Za-z0-9]{1,6}$/.test(s))) continue;
        hits++;
        if (bases.some((b) => { try { return fs.existsSync(path.join(b, cand)); } catch (e) { return false; } })) continue;
        // 1101 起 产物库/文档 按 企业/YYYY-MM 分层（规则见 products-layout.json，执行器
        // archive_products.py）。历史文档里的引用仍写平铺路径 `产物库/文档/xxx.md`，而文件实际
        // 躺在 `产物库/文档/<企业>/<月>/` 里——这是**搬迁的预期结果，不是写错路径**。
        // 稿件名自带企业前缀与日期、全局唯一，故按 basename 在产物库/文档 下递归回退一次；
        // 命中即通过，并计入 productFallback 供 --verbose 复核，不做无声放行。
        if (cand.startsWith('产物库/文档/') || cand.startsWith('产物库/图片/')) {
          const hit = productsIndex(root).get(path.basename(cand));
          if (hit) { productFallback.push({ rel, line: i + 1, cand, hit }); continue; }
        }
        const allow = PATH_REF_ALLOW.find((a) => a.re.test(cand));
        if (allow) { allowed.push({ rel, line: i + 1, cand, why: allow.why }); continue; }
        if (archiveHas(root, path.basename(cand))) { archived.push({ rel, line: i + 1, cand }); continue; }
        bad.push({ rel, line: i + 1, cand, text: ln.trim().slice(0, 100) });
      }
    });
  }
  stats.pathRefs = hits;
  stats.pathRefsBad = bad.length;
  stats.pathRefsAllowed = allowed.length;
  stats.pathRefsProductFallback = productFallback.length;
  if (productFallback.length) {
    notes.push(`产物库/文档 已分层：${productFallback.length} 处引用按文件名回退解析到 企业/月份 子目录（搬迁后的预期形态，不是写错）`);
  }
  const seen = new Set();
  for (const b of bad) {
    if (seen.has(b.cand)) continue;
    seen.add(b.cand);
    issues.push(`悬空路径引用：${b.rel}:${b.line} 写 \`${b.cand}\`，按「文档目录 / 所属 skill 根 / 工作空间根 / publish-pipeline(\\auth-manager \\sites)」各基址都找不到`
      + '——目录写错、文件改名，或扩展名写错（如 .json vs .jsonl）。原文：「' + b.text + '」');
  }
  if (bad.length > seen.size) {
    notes.push(`另有 ${bad.length - seen.size} 处悬空路径引用与上面同因（同一路径在别处重复出现），不重复打印`);
  }
  const seenA = new Set();
  for (const a of allowed) {
    if (seenA.has(a.cand)) continue;
    seenA.add(a.cand);
    notes.push(`已豁免的路径引用：\`${a.cand}\`（${a.rel}:${a.line}）—— ${a.why}`);
  }
  if (archived.length) {
    const uniq = [...new Set(archived.map((x) => x.cand))];
    notes.push(`引用了 ${uniq.length} 个已归档路径（_archive\\ 里有同名文件，正文写明归档位置即可）：${uniq.join('、')}`);
  }
}

// 1014 立闸：AGENTS.md 早规定「引用代码位置写函数名/常量名，别写 index.js:160」，但只有文本没有闸门，
//   存量就一直没人当回事（本次改 index.js/server.js 各一行，文档里那些行号当场指到别的东西上——正是该治的病）。
//   现在**新增即判负**。下面 FREEZE 是立闸当天的欠账快照（条目＝`文档路径|被引文件基名|行号`），只许减不许增：
//   改掉一条就从这里删一条；往里加条目＝给新欠账开后门。
const LINE_REF_FREEZE = new Set([
  'AGENTS.md|index.js|160',
  '规范/示例企业A官网发文流程.md|index.js|213',
  '规范/发布管线运维.md|index.js|158',
  '规范/发布管线运维.md|publish-feed.js|175',
  '规范/发布管线运维.md|spec-book.js|204',
  '规范/发布管线运维.md|toutiao.v4.js|467',
  '规范/发布管线运维.md|index-unified.html|771',
  '规范/发布管线运维.md|foo.js|999',
  '规范/各平台写法规范.md|baijiahao.v4.js|144',
  '规范/各平台写法规范.md|douyin.v4.js|163',
  '规范/各平台写法规范.md|sohu.v4.js|112',
  '.workbuddy/skills/geo-article-generator/SKILL.md|cdp.js|57',
  '产物库/文档/Agent记忆库/project-ai-label-code-truth-0916.md|baijiahao.v4.js|144',
  '产物库/文档/Agent记忆库/project-ai-label-code-truth-0916.md|sohu.v4.js|112',
  '产物库/文档/Agent记忆库/project-ai-label-code-truth-0916.md|douyin.v4.js|163',
  '产物库/文档/Agent记忆库/project-arch-review-0917-findings.md|state.js|18',
  '产物库/文档/Agent记忆库/project-geo-9222-page-reaper-0921.md|cdp.js|57',
  '产物库/文档/Agent记忆库/project-toutiao-not-public-0917.md|toutiao.v4.js|467',
  '产物库/文档/Agent记忆库/project-yidian-platform-feasibility-0911.md|index.js|158',
  '产物库/文档/Agent记忆库/reference-check-doc-refs.md|foo.js|999',
]);

// A3：`某文件.js:120` 这类**行号引用**会随文件增长而腐烂。判据只做能判定的那一半——
//   文件找得到、但行号已超出该文件总行数 ⇒ 明确腐烂，报红；否则只提示。
//   实测案例：publish-pipeline/README.md 曾写「缺 platforms 就会 TypeError，见 index.js:160」，
//   那一行其实是 MODE_PROBE 分支——同一句里行号与失败形态一起错了，正是这类引用的通病。
function checkLineRefs(root, docs, issues, notes, stats) {
  // ⚠ 文件名必须允许带目录段（`scripts/real.js:9999`）。只取 basename 的话，带目录的引用会因为
  //   「按基名四处找得到同名文件」而**静默跳过**——那正是本文件另一处（断言 A）被诟病的同一种瞎。
  //   0922 自测当场抓到：`scripts/real.js:9999` 一个 issue 都没报（反例 12 报 FAIL）。
  const RE = /\b([A-Za-z0-9_\-/\\]+\.(?:js|py|ps1|bat|json)):(\d{1,6})\b/g;
  const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } };
  let hits = 0, rotten = 0;
  const hints = [];
  let frozen = 0;   // 1014：命中冻结清单的存量条数（只减不增）
  for (const doc of docs) {
    const rel = path.relative(root, doc).replace(/\\/g, '/');
    const bases = docBases(root, doc);
    const lines = fs.readFileSync(doc, 'utf8').split(/\r?\n/);
    lines.forEach((ln, i) => {
      RE.lastIndex = 0;
      let m;
      while ((m = RE.exec(ln)) !== null) {
        const file = m[1], num = parseInt(m[2], 10);
        // 先按「写的那个相对路径」解，解不到再退回按 basename 解（行号判据只需要「找到那个文件」，
        // 但报红时会把解析到的真实路径打出来，选错了看得见）
        let cands = bases.map((b) => path.join(b, file)).filter(isFile);
        if (!cands.length) cands = bases.map((b) => path.join(b, path.basename(file))).filter(isFile);
        if (!cands.length) continue;   // 文件本身找不到＝断言 A/A2 的活，这里不重复报
        hits++;
        const relFile = path.relative(root, cands[0]).replace(/\\/g, '/');
        const total = fs.readFileSync(cands[0], 'utf8').split(/\r?\n/).length;
        if (num > total) {
          rotten++;
          issues.push(`行号引用已腐烂：${rel}:${i + 1} 写 \`${file}:${num}\`（解析到 ${relFile}），但该文件只有 ${total} 行`
            + '——行号会随任何改动失效；引用代码位置请改写成**函数名 / 常量名 / 日志原文**这类能被 grep 到的锚点');
        } else {
          const freezeKey = rel + '|' + path.basename(file) + '|' + num;
          if (LINE_REF_FREEZE.has(freezeKey)) frozen++;
          else issues.push(`行号引用（新增即判负）：${rel}:${i + 1} \`${file}:${num}\`（${relFile} 共 ${total} 行）`
            + '——AGENTS.md 规定引用代码位置要用**函数名 / 常量名 / 日志原文**这类能被 grep 到的锚点；LINE_REF_FREEZE 是 1014 立闸时的欠账登记，不是许可证');
        }
      }
    });
  }
  stats.lineRefsFrozen = frozen;
  stats.lineRefs = hits;
  stats.lineRefsRotten = rotten;
  stats.lineRefHints = hints.length;
  if (frozen) notes.push(`存量行号引用（都在 1014 冻结清单内，只许减不许增）：${frozen} 处 —— 清单正本＝本文件 LINE_REF_FREEZE`);
  if (hints.length) {
    notes.push(`另有 ${hints.length} 处行号引用尚未超出文件长度（暂只提示，但行号会漂；建议改成符号名）：` + hints.slice(0, 3).join('；'));
  }
}

// 1014：超期归档清除后的「退役引用」名单。这些名字**原件已永久删除**——`_archive/` 既不入 git（0 个追踪文件）
//   也不随整体包，删除用的是 shutil.rmtree（不进回收站），拿不回来。文档里保留它们**是有意的历史取证**
//   （句内已就地标注「原件已清除」），所以判负没有意义；反过来，名单外的脚本名一旦找不到仍照旧判红。
//   ⚠ 往这里加条目＝等价于「永久免清」换个位置复发，必须先确认原件真的没了、且文档那句已标注。
const RETIRED_ARCHIVE_REFS = new Set([
  'update-shunqi-prod-0907.js',        // _archive/202609/scripts/（0907 顺企网编辑态更新实测件）
  'verify-shunqi-prod-update.js',      // 同上，配套核验件
  'geo_login_v8_0911.js',              // _archive/202609/cred-scripts-retired-0917/（GEO 登录态诊断史）
  'migrate-export.js',                 // _archive/202609/deprecated-migrate-scripts/（0908 因 DPAPI 作废）
  'migrate-import.js',                 // 同上
  'lib/stealth.js',                    // _archive/202609/dead-code-0910/（0910 审计移除的反检测件）
  'gen_ld_terms_focus_1012.py',          // 1014 零引用一次性脚本批次；知识库 README 已就地标注，取回走 git 历史
]);

function checkScriptRefs(root, docs, index, issues, notes, stats) {
  const seen = new Map();
  for (const d of docs) {
    const rel = path.relative(root, d).replace(/\\/g, '/');
    const txt = fs.readFileSync(d, 'utf8');
    let m;
    while ((m = SCRIPT_RE.exec(txt))) {
      const key = m[1];
      if (!seen.has(key)) seen.set(key, { docs: new Set(), refs: [] });
      seen.get(key).docs.add(rel);
      seen.get(key).refs.push(m[0].replace(/\\/g, '/'));
    }
  }
  stats.refsScanned = seen.size;
  for (const [name, info] of seen) {
    const locs = index.get(name) || [];
    if (locs.length === 0) {
      // `backfill_batchNN.json` 这类带占位符的引用不算悬空
      if (/NN|<\w+>/.test(name)) continue;
      if (RETIRED_ARCHIVE_REFS.has(name)) {
        notes.push(`引用了已清除的归档脚本 \`${name}\`（1014 超期归档轮永久删除，正文已就地标注）——不再判负`);
        continue;
      }
      issues.push(`悬空引用：规则文档引用了不存在的脚本 \`${name}\`（被 ${[...info.docs].join(' , ')} 引用）`);
      continue;
    }
    const inTmp = locs.filter((l) => l.startsWith('临时文件/'));
    const outTmp = locs.filter((l) => !l.startsWith('临时文件/'));
    // 长期脚本只躺在 临时文件\ → 不被整体包分发，换机即丢
    if (outTmp.length === 0 && inTmp.length > 0) {
      issues.push(`长期脚本放错位置：\`${name}\` 只存在于 临时文件\\（该目录不进整体包，换机即丢）` +
        `——应移到 工具脚本\\ 或对应 skill 的 scripts\\，并同步 ${[...info.docs].join(' , ')} 里的引用`);
    } else if (outTmp.length > 0 && outTmp.every((l) => l.startsWith('_archive/'))) {
      notes.push(`引用了已归档脚本 \`${name}\`（${outTmp[0]}）——正文里写明归档路径即可，属正常留档`);
    }
  }
}

// 断言 E（0920 新增）：工具脚本\ 是「长期可复用脚本」的正本目录（随整体包分发、永不被瘦身清理），
//   但断言 A 的方向是单向的——只问「文档里引的脚本在不在」，从不反问「磁盘上的脚本有没有人引」，
//   于是这个目录只增不减（0920 实测 57 个文件，而 AGENTS.md 写 43、目录 README 写 45）。
//   没人引用的脚本＝没人知道它为什么在、也没人敢删，正是本次审计要抓的那一类。
//   ⚠ 采集方式：把候选目录的**全部文件名拼成一条正则**，对引用面单遍扫描。
//     别按「每个脚本 × 全文」各扫一遍（等于全仓读盘上百次），也别用"把自身内容从大串里 replace 掉"
//     来排除自引用——内容相同的两个文件会互相冒充成「有人引用」。
//   0922：同一条判据**同时套到 publish-pipeline\scripts\**——那个目录此前没有任何反向核对
//   （105 个文件只增不减），而它与 工具脚本\ 同属「随包分发、不会自己被清」的长期资产。
const ORPHAN_GRACE_DAYS = 7;   // 刚落地的新脚本允许暂时没登记（多会话并行是常态，别会话可能正在写它）
const ORPHAN_SKIP = new Set(['node_modules', 'runtime', 'chrome-win64', 'profiles', 'out', 'input',
  'auth-state', '_archive', '.git', '__pycache__', '导出整体包', '发布更新包', '临时文件']);
const ORPHAN_EXT = /\.(md|js|py|ps1|bat|txt|html|json)$/i;
const ORPHAN_MAX_BYTES = 600 * 1024;

// 受检目录清单：dir＝候选脚本所在目录；label＝报错文案里的写法；readme＝该目录的登记面
const ORPHAN_DIRS = [
  { dir: '工具脚本', label: '工具脚本\\', statsKey: 'toolScripts', orphanKey: 'orphans',
    register: '工具脚本\\README.md' },
  { dir: 'publish-pipeline/scripts', label: 'publish-pipeline/scripts\\', statsKey: 'pipeScripts', orphanKey: 'pipeOrphans',
    register: 'publish-pipeline\\scripts\\README.md' },
];

function scanOrphanRefs(root, docs, candByName, readmeRel) {
  const names = [...candByName.keys()];
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(names.map(esc).join('|'), 'g');
  const hit = new Map(names.map((n) => [n, { rule: false, readme: false, memory: false, code: false, from: null }]));
  const readmeAbs = readmeRel ? path.resolve(path.join(root, readmeRel.replace(/\//g, path.sep))) : null;
  let total = 0, files = 0;
  const eat = (abs, bucket) => {
    let st; try { st = fs.statSync(abs); } catch (e) { return; }
    if (!st.isFile() || st.size > ORPHAN_MAX_BYTES) return;
    let txt = ''; try { txt = fs.readFileSync(abs, 'utf8'); } catch (e) { return; }
    files++; total += txt.length;
    // 登记面 README 就躺在被遍历的目录树里，walk() 会把它再吃一次进 code 桶，
    // 于是「只写在 README」这个计数**恒为 0**（0922 实测，两个受检目录都如此）。
    // 这里钉死它只算 readme 桶，那条提示才重新有意义。
    if (readmeAbs && path.resolve(abs) === readmeAbs) bucket = 'readme';
    // 脚本自己提到自己的名字不算引用——但**只跳这一处命中**。1105 前是整份文件 return，
    // 于是 A 引用 B 时只要 A 自己也是候选脚本，B 的引用就整份看不见（实测：
    // run-example_a-shunqi-daily.bat 调 sq_unstick_guard.js 被当成零引用，差点白登记一条）。
    const selfName = path.basename(abs);
    let m; re.lastIndex = 0;
    while ((m = re.exec(txt))) {
      if (m[0] === selfName) continue;
      const h = hit.get(m[0]);
      if (h) { h[bucket] = true; if (!h.from) h.from = path.relative(root, abs).replace(/\\/g, '/'); }
    }
  };
  docs.forEach((d) => eat(d, 'rule'));
  if (readmeRel) eat(path.join(root, readmeRel.replace(/\//g, path.sep)), 'readme');
  else eat(path.join(root, '工具脚本', 'README.md'), 'readme');
  // 0924：.workbuddy/zcode-memory 已不存在（ZCode 卸载后记忆正本迁到 产物库/文档/Agent记忆库/）。
  // ⚠ 这一串目录里留一个不存在的路径＝**那一片的扫描面静默缩成 0**（记忆里的脚本引用从此没人查），
  //   与 tidy 那边是同一类毛病；改路径时必须同时确认新路径真的在。
  for (const d of ['.workbuddy/memory', '产物库/文档/Agent记忆库', '.workbuddy/zcode-backup']) {
    const p = path.join(root, d);
    let ents; try { ents = fs.readdirSync(p); } catch (e) { continue; }
    for (const f of ents) if (ORPHAN_EXT.test(f)) eat(path.join(p, f), 'memory');
  }
  const walk = (dir) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!ORPHAN_SKIP.has(e.name)) walk(full); }
      else if (ORPHAN_EXT.test(e.name)) eat(full, 'code');
    }
  };
  walk(path.join(root, 'publish-pipeline'));
  walk(path.join(root, '工具脚本'));
  walk(path.join(root, '.workbuddy', 'skills'));
  eat(path.join(root, 'runtime', 'selfcheck.js'), 'code');
  return { hit, total, files };
}

function scanOrphanDir(root, docs, issues, notes, stats, spec, real) {
  const dir = path.join(root, spec.dir.replace(/\//g, path.sep));
  if (!fs.existsSync(dir)) return;                 // 夹具/新机没这个目录＝没有这项检查，不算红
  const files = fs.readdirSync(dir).filter((f) => /\.(js|py|ps1|bat)$/.test(f) && fs.statSync(path.join(dir, f)).isFile());
  const candByName = new Map(files.map((f) => [f, path.join(dir, f)]));
  const scanned = scanOrphanRefs(root, docs, candByName, spec.dir + '/README.md');
  // 「引用面过小＝采集失效」这道闸**只在真实工作空间上生效**：真实语料是 3.7 MB，低于 50 KB
  // 说明扫盘坏了（坏掉的采集只会让候选全被判成孤儿，那还算响的；真正阴的是**候选列表本身读空**
  // → 0 个候选 → 0 个孤儿 → 静默全绿）。自测夹具是刻意做小的（几百字符），对它套这条会把
  // 三个本来该报绿的正例一起打成红——0922 实测踩过。
  if (real && scanned.total < 50000) {
    issues.push(`${spec.label} 孤儿脚本检查的引用面只有 ${scanned.total} 字符 / ${scanned.files} 个文件（下限 50000）`
      + '——采集失效，不许静默按「全部有人引」通过（同族毛病：配置类静默降级）');
    return;
  }
  const DAY = 86400000;
  let orphans = 0, fresh = 0, onlyReadme = 0;
  for (const f of files) {
    const full = candByName.get(f);
    const ageDays = (Date.now() - fs.statSync(full).mtimeMs) / DAY;
    const h = scanned.hit.get(f);
    const any = h.rule || h.readme || h.memory || h.code;
    if (any) {
      if (h.readme && !h.rule && !h.memory && !h.code) {
        onlyReadme++;
        notes.push(`只被 ${spec.register} 提到、规则册与代码都没引：\`${f}\`（README 算登记，但只写在 README 基本没人用得上）`);
      }
      continue;
    }
    if (ageDays <= ORPHAN_GRACE_DAYS) {
      fresh++;
      notes.push(`新落脚本尚在宽限期：${spec.label}${f}（${ageDays.toFixed(1)} 天前，满 ${ORPHAN_GRACE_DAYS} 天仍零引用才报红）`);
      continue;
    }
    orphans++;
    issues.push(`孤儿脚本：${spec.label}${f} 已存在 ${Math.floor(ageDays)} 天，但 AGENTS.md / 规范\\ / skill / ${spec.register} / 记忆与定时任务 prompt / 其它脚本 里零引用`
      + '。该目录随整体包分发、永不被瘦身清理，没人引用的脚本等于没人知道它凭什么在。'
      + `二选一：在 ${spec.register}（或对应规范册）写一句它是什么、什么时候用；或归档进 _archive\\`);
  }
  stats[spec.statsKey] = files.length;
  stats[spec.orphanKey] = orphans;
  stats[spec.statsKey + 'Fresh'] = fresh;
  stats[spec.statsKey + 'OnlyReadme'] = onlyReadme;
  stats.corpusChars = scanned.total;
  stats.corpusFiles = scanned.files;
}

function checkScriptOrphans(root, docs, issues, notes, stats, real) {
  for (const spec of ORPHAN_DIRS) scanOrphanDir(root, docs, issues, notes, stats, spec, real);
}

// 断言 B：别名表 —— 目标文件/小节必须存在；别名若出现在「非声明目标」的规则文档里＝指错了
function checkAliasTable(root, agPath, docs, issues, notes, stats) {
  const aliasRel = 'publish-pipeline/rules/section-aliases.json';
  const aliasPath = path.join(root, aliasRel);
  if (!fs.existsSync(aliasPath)) { issues.push(`别名表正本不存在：${aliasRel}（AGENTS.md 只保留指针）`); return; }
  let aliasRows;
  try { aliasRows = JSON.parse(fs.readFileSync(aliasPath, 'utf8')).rows; }
  catch (e) { issues.push(`别名表正本 ${aliasRel} 不是合法 JSON：${e.message}`); return; }
  const rows = (aliasRows || []).map((r, i) => ({ n: `${aliasRel}#${i + 1}`, terms: r.terms || [], right: r.right || '' }));
  if (!rows.length) { issues.push('别名表一行都没解析出来（不许静默当成「没有这项检查」）'); return; }
  stats.aliasRows = rows.length;

  const cache = new Map();
  const read = (rel) => {
    if (cache.has(rel)) return cache.get(rel);
    const p = path.isAbsolute(rel) ? rel : path.join(root, rel.replace(/\//g, path.sep));
    const v = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    cache.set(rel, v); return v;
  };
  // 其余规则文档（用于抓「别名指错文件」——正文其实躺在别的册子里）
  const others = docs
    .map((d) => path.relative(root, d).replace(/\\/g, '/'))
    .filter((rel) => rel !== 'AGENTS.md');

  let aliasCount = 0;
  for (const r of rows) {
    const right = r.right || '';
    const terms = Array.isArray(r.terms) ? r.terms : [];
    const targets = [...right.matchAll(/`([^`]+\.md)`/g)].map((m) => m[1]);
    const selfOnly = r.selfOnly === true;
    if (!terms.length) { issues.push(`${r.n} 别名表行缺 terms（JSON 形态坏）`); continue; }
    aliasCount += terms.length;
    // B1：右侧声明的目标文件必须存在
    for (const t of targets) {
      if (!t.includes('.md')) continue;
      if (read(t) === null) issues.push(`L${r.n} 别名表目标文件不存在：\`${t}\``);
    }
    // B2：右侧「...」里**像小节标题的**才要求命中。右侧还会出现正常的引述
    //     （如「退役别名」这种说明性用词），一刀切会把说明文字误判成缺失的小节。
    const looksLikeSection = (t) => /^[一二三四五六七八九十百零\d]+[、.．]/.test(t) || t.includes('、');
    const rightTerms = [...right.matchAll(/「([^」]+)」/g)].map((m) => m[1]).filter(looksLikeSection);
    for (const rt of rightTerms) {
      const ok = targets.some((t) => { const c = read(t); return c && c.includes(rt); });
      if (!ok && targets.length) issues.push(`L${r.n} 别名表里的小节「${rt}」在 ${targets.join('/')} 里 0 命中`);
    }
    if (selfOnly) {
      const ag = read('AGENTS.md');
      for (const t of terms) if (ag && !ag.includes(t)) issues.push(`L${r.n} 声明「仍在本文件」的别名「${t}」在 AGENTS.md 里找不到`);
      continue;
    }
    // B3：别名必须能在**声明目标**里找到；若找不到、却在别的规则文档里找得到 → 指错了文件。
    //     ⚠ 例外：正文里**明确标注为旧名/已作废**的引述不算指错（那是历史说明，不是正文落点）。
    const RETIRED_MARK = ['旧名', '旧编号', '旧节名', '已无', '作废', '退役', '已退为'];
    for (const term of terms) {
      const inTarget = targets.some((t) => { const c = read(t); return c && c.includes(term); });
      if (inTarget) continue;
      const misrouted = others.filter((rel) => {
        if (targets.indexOf(rel) >= 0) return false;
        const c = read(rel);
        if (!c || !c.includes(term)) return false;
        // 只看「真正出现该词、且未被标注为旧名」的行
        return c.split(/\r?\n/).some((ln) => ln.includes(term) && !RETIRED_MARK.some((k) => ln.includes(k)));
      });
      if (misrouted.length) {
        issues.push(`L${r.n} 别名「${term}」指错文件：声明在 ${targets.join('/') || '(未写目标)'}，正文实际出现在 ${misrouted.join(' , ')}`);
      } else {
        // 全仓规则文档里只剩这一处提到它 —— 名字已退役，属于「旧名」的正当情形，只提示
        notes.push(`L${r.n} 别名「${term}」在所有规则文档里只出现在本表（名字已退役／目标册子已无此字面名）`);
      }
    }
  }
  stats.aliases = aliasCount;
}

// 断言 D：`AGENTS.md「节名」` 式引用的节名必须能在 AGENTS.md 全文里找到（0917 立）
// 为什么：geo-article-publish/SKILL.md 曾两处写「见 AGENTS.md『成稿回填 GEO 后台』…」，而该两节
// 0915 拆册时已搬进 规范/示例企业B-口径与官媒任务.md——断言 A/B 只查脚本路径与别名表，
// 看不见「节名指错文件」这类断链。AGENTS.md 因 100 KB 预算不断往规范册搬节，这类断链会持续产生。
// 判据分级：节名在 AGENTS.md 全文 0 命中，但能在已外置的 section-aliases.json 里命中 → 旧节名，
// 只提示改指目标册；两处都 0 命中 → 报红。只查紧跟 AGENTS.md 的「…」（≤8 个连接字符），
// 远处的「…」是普通引语（如兜底提示词原文），不作节名论。
function termsAfterAgentsMd(line) {
  const out = [];
  const re = /AGENTS\.md/g;
  let m;
  while ((m = re.exec(line))) {
    let j = m.index + m.length;
    const start = j;
    while (j < line.length && j - start <= 8 && line[j] !== '「') j++;
    while (line[j] === '「') {
      const k = line.indexOf('」', j);
      if (k < 0) break;
      out.push(line.slice(j + 1, k));
      j = k + 1;
    }
  }
  return out;
}

function checkSectionRefs(root, agPath, docs, issues, notes, stats) {
  if (!fs.existsSync(agPath)) return; // 缺文件已由断言 B 报过
  const agText = fs.readFileSync(agPath, 'utf8');
  const agLines = agText.split(/\r?\n/);
  const aliasRel = 'publish-pipeline/rules/section-aliases.json';
  const aliasPath = path.join(root, aliasRel);
  const aliasTerms = new Set();
  if (fs.existsSync(aliasPath)) {
    try {
      for (const r of JSON.parse(fs.readFileSync(aliasPath, 'utf8')).rows || []) {
        for (const t of r.terms || []) aliasTerms.add(t);
      }
    } catch (_) { /* 断言 B 已报 JSON 坏；这里不重复 */ }
  }
  stats.sectionRefs = 0;
  for (const d of docs) {
    const rel = path.relative(root, d).replace(/\\/g, '/');
    if (rel === 'AGENTS.md') continue; // 自引用的正文就在同一文件，恒可解析
    const lines = fs.readFileSync(d, 'utf8').split(/\r?\n/);
    lines.forEach((ln, idx) => {
      if (!ln.includes('AGENTS.md')) return;
      for (const term of termsAfterAgentsMd(ln)) {
        stats.sectionRefs++;
        if (!agText.includes(term)) {
          if (aliasTerms.has(term)) {
            notes.push(`${rel} L${idx + 1}：引用的 AGENTS.md「${term}」是已外置旧节名（解析见 ${aliasRel}）——宜直接改指别名表目标册`);
          } else {
            issues.push(`${rel} L${idx + 1} 引用了 AGENTS.md「${term}」，但 AGENTS.md 全文与别名表都找不到该节名（拆册搬走了？把引用改指 规范/ 对应册）`);
          }
          continue;
        }
      }
    });
  }
}

// 断言 D2（0920 新增）：AGENTS.md 里「运维册「节名」」这类**指向规范册的节名**必须逐字出现在目标册里。
// 为什么：断言 D 只查紧跟字面 `AGENTS.md` 的节名，指向 规范/ 册的那一类它看不见——而 AGENTS.md 的
//   日常动作就是"把长节搬进册子、原地留一行指针"，指针写**意译名**过阵子就 grep 不到了。
//   0920 实测 9 处「运维册「X」」里有 2 处是意译（「取消授权三态判读」→ 册内原名
//   「示例企业A部分平台被用户主动取消授权」的三态判读；「视频号图文 · 0916 实测定论」→ 原名带「（channels）」），
//   人靠上下文找得到、机器一律判 0 命中，正是"改了册子没人回头改指针"的那类漂移。
const BOOK_ALIAS = {
  '运维册': '规范/发布管线运维.md',
  '发布管线运维册': '规范/发布管线运维.md',
  '正本': '规范/各平台写法规范.md',
  '写法正本': '规范/各平台写法规范.md',
};

// D2（1014 立·1015 扩面）：「册名「节名」」这类指针，节名必须是**目标册里的原文**（能被 grep 到）。
//   立闸时只扫 AGENTS.md；1015 切二级分册把正文搬进 `规范/发布管线-*.md` 后暴露出两个盲区：
//   ①别处（其它册 / skill / Agent 记忆库）的指针照旧写主册，人按指针走只能找到一行指针；
//   ②「本册「X」节/条」这种自指形压根没解析。现扫**全部规则文档**（ruleDocs 的扫描面），三种形式都收。
//   ⚠ 判定用 includes（不是「必须等于某个 `## ` 标题」）：册里大量指针指的是**小节内的某一条**，
//     硬要求等于标题会把好指针一起判红；代价＝「主册只剩一行指针、别处的指针照旧写主册」这种形态拦不住，
//     所以搬册时**必须同批改指针**（AGENTS.md 别名表就是那条改引），别指望这道闸替你发现。
function checkBookSectionRefs(root, agPath, issues, notes, stats) {
  const bookText = {};
  const readBook = (rel) => {
    if (bookText[rel] === undefined) {
      try { bookText[rel] = fs.readFileSync(path.join(root, rel.replace(/\//g, path.sep)), 'utf8'); }
      catch (e) { bookText[rel] = null; }
    }
    return bookText[rel];
  };
  const RE_ALIAS = /(运维册|发布管线运维册|写法正本|正本)「([^」]{2,40})」/g;
  const RE_FILE = /规范[\/\\]([^\s`|「」*]+?\.md)`?[^「]{0,12}「([^」]{2,40})」/g;
  const RE_SELF = /(本册|该册|同册)[^」]{0,10}「([^」]{2,40})」[节条]/g;
  stats.bookSectionRefs = 0;
  // 扫描面＝规则文档 + **Agent 记忆库主题文件**。记忆库为什么单列进来：它是未来会话最先读到的东西，
  //   而「运维册「X」」这类指针在主题文件里最多（1015 切二级分册时，主册正文搬走、记忆库里 4 条指针照旧
  //   写主册——ruleDocs 的面扫不到，只有人工审计抓出来）。其余断言的面不跟着扩，避免一次性点亮存量欠账。
  const memDir = path.join(root, '产物库', '文档', 'Agent记忆库');
  const surface = ruleDocs(root);
  let memCount = 0;
  try {
    for (const f of fs.readdirSync(memDir)) {
      if (f.endsWith('.md')) { surface.push(path.join(memDir, f)); memCount++; }
    }
  } catch (e) { /* 读不到＝下面显式判负，不静默少扫 */ }
  // 1017：下面两条是**基线类**断言（真实仓的扫描面与指针数），只对真实工作空间成立。
  // --selftest 的合成夹具按构造没有 Agent记忆库、也凑不满 60 处指针，硬套真实基线会让夹具永远红，
  // 而夹具要验的是 RE_ALIAS/RE_FILE/RE_SELF 的解析逻辑本身——1017 全量回归就被这个坑报成 22/26。
  const isRealRoot = path.resolve(root) === path.resolve(WS);
  if (isRealRoot && memCount === 0) {
    issues.push('D2 的 Agent 记忆库扫描面为空或读不到：' + memDir
      + '——记忆库主题文件里的册名指针从此没人验（少一个扫描面＝静默失效），先确认这个落点还在不在');
  }
  stats.bookSectionMemDocs = memCount;
  for (const abs of surface) {
    const where = path.relative(root, abs).replace(/\\/g, '/');
    let text; try { text = fs.readFileSync(abs, 'utf8'); } catch (e) { continue; }
    const isBook = /^规范\//.test(where);
    text.split(/\r?\n/).forEach((ln, idx) => {
      const refs = [];
      let m;
      // 形式一：别名式册名 + 「节名」，如 运维册「人工补发」
      RE_ALIAS.lastIndex = 0;
      while ((m = RE_ALIAS.exec(ln))) refs.push([BOOK_ALIAS[m[1]], m[2], m[1]]);
      // 形式二：显式文件名 + 「节名」，如 `规范/示例企业A官网发文流程.md`「发文接口」
      //   ⚠ 文件名段禁 `*`：`规范/*.md` 这类 **glob 写法**（讲的是规则本身、不是某一册）不是指针，
      //   收进来会把 scripts/README.md 那句「规范/*.md 每册的本册目录」判成指向不存在的册子。
      RE_FILE.lastIndex = 0;
      while ((m = RE_FILE.exec(ln))) refs.push(['规范/' + m[1], m[2], '规范/' + m[1]]);
      // 形式三：自指「本册/该册/同册「X」节|条」，目标册＝文件自身（只有 规范/ 下的册适用）
      if (isBook) {
        RE_SELF.lastIndex = 0;
        while ((m = RE_SELF.exec(ln))) refs.push([where, m[2], m[1]]);
      }
      for (const [rel, term, label] of refs) {
        if (!rel) continue;
        stats.bookSectionRefs++;
        const txt = readBook(rel);
        if (txt === null) {
          issues.push(`${where} L${idx + 1} 的指针 ${label}「${term}」指向的册子读不到：${rel}`);
          continue;
        }
        if (!txt.includes(term)) {
          issues.push(`${where} L${idx + 1} 指针失效：${label}「${term}」在 ${rel} 里逐字 0 命中`
            + '——要么改成册子里的原文标题（要能被 grep 到），要么这节真的没了；别留着意译名，机器拦不住第二次漂移');
        }
      }
    });
  }
  // 命中数下限＝解析器自证：1015 立闸时这套面实测 160+ 处，跌到 60 以下说明某个正则被改坏了（静默失效形态）。
  //   ⚠ D2_FLOOR 是**测试位**（把这条断言逼红一次用），不是可调阈值——正常跑不许设它。
  const d2Floor = Number(process.env.D2_FLOOR || 60);
  if (isRealRoot && stats.bookSectionRefs < d2Floor) {
    issues.push(`D2 只解析到 ${stats.bookSectionRefs} 处「册名「节名」」指针（下限 ${d2Floor}，基线现算＝看本脚本 stats 行）`
      + '——指针明明存在却解析不出来＝这道闸已经空转，去 check_doc_refs.js 的 RE_ALIAS/RE_FILE/RE_SELF 核对');
  }
}


function checkCountsAndNames(root, agPath, issues, stats, wiring) {
  const wiringCount = wiring.length;
  const ag = fs.existsSync(agPath) ? fs.readFileSync(agPath, 'utf8') : '';
  // C1：接线处数。AGENTS.md 的措辞是「**七处接线一个都不能漏（0916 起由五处扩为七处）**」，
  //     所以认 N处接线 / 接入平台…N处 两种写法（先认前者，它才是现在用的那个）。
  const m = ag.match(/([一二三四五六七八九十百零\d]+)处接线/) || ag.match(/接入平台[^\n]{0,80}?([一二三四五六七八九十百零\d]+)处/);
  const cn2num = (s) => ({ 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }[s]);
  let stated = null;
  if (m) {
    const s = m[1];
    if (/^\d+$/.test(s)) stated = parseInt(s, 10);
    else if (s === '十一') stated = 11;
    else if (s === '十二') stated = 12;
    else if (s === '十三') stated = 13;
    else if (s === '十四') stated = 14;
    else if (s === '十五') stated = 15;
    else if (/^十[一二三四五]$/.test(s)) stated = 10 + cn2num(s[1]);
    else stated = cn2num(s);
  }
  stats.wiringCount = wiringCount;
  stats.wiringStated = stated;
  if (stated === null) {
    issues.push(`AGENTS.md 里没找到「接入平台…N处」的处数声明（本脚本的清单是 ${wiringCount} 处）——声明被删了就补上，别让它消失`);
  } else if (stated !== wiringCount) {
    issues.push(`接线处数不一致：AGENTS.md 写「${m[1]}处」，本脚本 WIRING 清单是 ${wiringCount} 处——改一处必须改两处`);
  }
  // C2：接线清单里的文件必须真实存在
  for (const w of wiring) {
    if (w.file.includes('<key>')) {
      const dir = path.join(root, path.dirname(w.file));
      if (!fs.existsSync(dir)) issues.push(`接线处「${w.id}」目录不存在：${w.file}`);
      continue;
    }
    if (!fs.existsSync(path.join(root, w.file.replace(/\//g, path.sep)))) {
      issues.push(`接线处「${w.id}」文件不存在：${w.file}（清单过期了？）`);
    }
  }
  // C3：实际存在的 skill 必须登记在 AGENTS.md 的**现役清单段**里（0925 收紧：原判据是全文子串
  //   `ag.includes(s)`，被「用户级多出 X、未登记」这类点名骗过一次——X 明明没登记却判它已登记。
  //   判据唯一实现见 lib/skill-roster.js，与 check_skill_roster.js 的 R2 同源，不许各抄一份）
  const sk = path.join(root, '.workbuddy', 'skills');
  const skills = fs.existsSync(sk) ? fs.readdirSync(sk).filter((d) => fs.statSync(path.join(sk, d)).isDirectory()) : [];
  stats.skills = skills.length;
  const rosterSeg = agentsRosterSegment(ag);
  if (skills.length && !rosterSeg) {
    issues.push('C3 现役清单段定位失败：AGENTS.md 里找不到「含 skill 归档约定 且带 现役（／现役： 引导语」的那一行⇒ 登记正本不可解析，' + skills.length + ' 条 skill 全部无法判登记');
  }
  for (const s of skills) {
    if (rosterSeg && !rosterSeg.includes(s)) {
      issues.push(`skill「${s}」不在 AGENTS.md 现役清单段里——漏登记（名字只在正文别处出现不算，如在「未登记」清单里被点名）`);
    }
  }
}

// ---------------------------------------------------------------- N2. 手写数字断言门（0922 漂移审计新增）
// 规则文档里「手写死的、可机器实测的清单数」是漂移重灾区（0922 抓到 13 平台 / 18 个平台 / 20 余条铁律）。
// ⚠ 只探**不会歧义**的短语：裸的「N 个平台」在规则里可能指 md2batch 的表、可直发的子集、某次统计的样本数，
//   探它＝给自己制造假警报，所以故意不探（宁少勿错，漏探的靠「文档别写死数字」这条规则收敛）。
// ⚠ 测不出真值一律报红，不许静默跳过（AGENTS.md「配置类静默降级」条）。
function measurePlatforms(root) {
  const f = path.join(root, 'publish-pipeline', 'auth-manager', 'platforms.js');
  if (!fs.existsSync(f)) return null;
  const n = (fs.readFileSync(f, 'utf8').match(/^ {2}[a-z][a-z0-9_]*:\s*\{/gm) || []).length;
  return n > 0 ? n : null;
}
function measureBooks(root) {
  const d = path.join(root, '规范');
  if (!fs.existsSync(d)) return null;
  const n = fs.readdirSync(d).filter((f) => f.endsWith('.md')).length;
  return n > 0 ? n : null;
}
function measureSections(root) {
  const f = path.join(root, '规范', '各平台写法规范.md');
  if (!fs.existsSync(f)) return null;
  const n = (fs.readFileSync(f, 'utf8').match(/^### 3\./gm) || []).length;
  return n > 0 ? n : null;
}
function measureCustomers(root) {
  const d = path.join(root, 'publish-pipeline', 'customers');
  if (!fs.existsSync(d)) return null;
  const n = fs.readdirSync(d).filter((f) => /\.json$/i.test(f) && !/^_/.test(f)).length;
  return n > 0 ? n : null;
}
const NUM_PROBES = [
  { what: '发布中心接入平台数', re: /现\s*\*{0,2}(\d+)\s*\*{0,2}\s*平台/g, truth: measurePlatforms, src: 'auth-manager/platforms.js' },
  { what: '发布中心接入平台数', re: /(\d+)\s*个接入平台/g, truth: measurePlatforms, src: 'auth-manager/platforms.js' },
  { what: '发布中心接入平台数', re: /(\d+)\s*平台自动发布管线/g, truth: measurePlatforms, src: 'auth-manager/platforms.js' },
  { what: '发布中心接入平台数', re: /(\d+)\s*平台管线/g, truth: measurePlatforms, src: 'auth-manager/platforms.js' },
  { what: '规范参考册数', re: /现\s*\*{0,2}(\d+)\s*\*{0,2}\s*册/g, truth: measureBooks, src: '规范/*.md 计数' },
  { what: '规范参考册数', re: /(\d+)\s*本(?:规范)?册/g, truth: measureBooks, src: '规范/*.md 计数' },
  { what: '写法册小节数', re: /(\d+)\s*个小节/g, truth: measureSections, src: '规范/各平台写法规范.md 的 ^### 3. 计数' },
  // 2026-12-02：客户全景从「五家」更正为「六家」；只匹配「内容客户 N 家」，
  // 避免把「3 家客户」「五账号矩阵」这类片段数字误当客户总数。
  { what: '内容客户数', re: /内容客户\s*(\d+)\s*家/g, truth: measureCustomers, src: 'publish-pipeline/customers/*.json' },
];

function checkNumericClaims(root, docs, issues, notes, stats, real) {
  let hits = 0, bad = 0;
  for (const doc of docs) {
    const lines = fs.readFileSync(doc, 'utf8').split('\n');
    const rel = path.relative(root, doc).replace(/\\/g, '/');
    lines.forEach((line, i) => {
      for (const p of NUM_PROBES) {
        p.re.lastIndex = 0;
        let m;
        while ((m = p.re.exec(line)) !== null) {
          hits++;
          const stated = parseInt(m[1], 10);
          let truth = null;
          try { truth = p.truth(root); } catch (e) { truth = null; }
          const where = `${rel}:${i + 1}`;
          if (truth === null) {
            bad++;
            issues.push(`数字断言无法实测：${where} 写了「${m[0]}」，但真值源 ${p.src} 读不出来——**测不出要报红，不许当成「没有这项检查」静默放行**`);
            continue;
          }
          if (stated !== truth) {
            bad++;
            issues.push(`数字断言漂移：${where} 写「${m[0]}」＝${stated}，${p.what}实测（${p.src}）＝${truth}。要么改文档，要么这条数本来就是易变量——按 0922 口径改成「跑命令现算」的指针，别手抄新数字`);
          }
        }
      }
    });
  }
  stats.numClaims = hits;
  stats.numClaimsBad = bad;
  if (real && hits === 0) {
    issues.push(`数字断言门在真实工作空间里一条都没命中（探针 ${NUM_PROBES.length} 条）——短语被改写或正则失效了，去 check_doc_refs.js 的 NUM_PROBES 核对；不许静默当成「文档里没有数字断言」通过`);
  }
  if (!real && hits === 0) notes.push('本夹具没有数字断言命中（夹具属正常；真实工作空间里 0 命中会报红）');
}

// ---------------------------------------------------------------- 介质路径现读门（1106 加）
// 触发实测：11-06 换 U 盘（旧盘 Ox Alpha E: 掉盘故障 → 新盘 TECLAST F:）只改了**一条**
// `git config publishcenter.usbPath`，而 `规范/发布打包与迁移.md` 把同一个值抄了两处
// （「1102 现行口径」条、「1017 备份位表」条）⇒ 当场漂成旧盘符，且旧盘符看着完全像现行值。
// 这是 0922「同一事实写在多处、只有一处有校验」的又一实例；真值住在 git config，文档只是抄件。
// 判据：文档里的字面赋值必须与现值一致；不一致报红并让改成现读指针（换介质不必回来改文档）。
const MEDIA_ASSIGN_RE = /publishcenter\.(usb|backup)Path`?\s*(?:＝|=|为)\s*`?([A-Za-z]:[^`，。；\r\n]*)/g;
const MEDIA_POINTER_RE = /git config --get publishcenter\.(?:usb|backup)Path/;
const mediaTruthCache = new Map();
function readMediaConfig(root, key) {
  // 夹具用 env 钉住现值（夹具目录不是 git 仓，读 git config 只会拿到本机那份，同 1105
  // 「默认值搬进本机 config 会打断夹具」那条口径）；真实工作空间不带 env ⇒ 现读 git config。
  const envKey = 'QODER_MEDIA_' + key.replace(/[^A-Za-z]/g, '_').toUpperCase();
  if (process.env[envKey] !== undefined) return process.env[envKey] || null;
  if (mediaTruthCache.has(key)) return mediaTruthCache.get(key);
  let truth = null;
  try {
    const out = execFileSync('git', ['config', '--get', key],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out) truth = out;
  } catch (e) { truth = null; }
  mediaTruthCache.set(key, truth);
  return truth;
}
const normMediaPath = (p) => String(p).replace(/[\\/]+/g, '/').replace(/\/+$/, '').trim().toLowerCase();

function checkMediaPathClaims(root, docs, issues, notes, stats, real) {
  let hits = 0, bad = 0, pointers = 0;
  for (const doc of docs) {
    const rel = path.relative(root, doc).replace(/\\/g, '/');
    const lines = fs.readFileSync(doc, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (MEDIA_POINTER_RE.test(line)) pointers++;
      MEDIA_ASSIGN_RE.lastIndex = 0;
      let m;
      while ((m = MEDIA_ASSIGN_RE.exec(line)) !== null) {
        hits++;
        const key = `publishcenter.${m[1]}Path`;
        const stated = m[2].trim();
        const where = `${rel}:${i + 1}`;
        const truth = readMediaConfig(root, key);
        if (truth === null) {
          bad++;
          issues.push(`介质路径断言无法实测：${where} 写了「${key} ＝ ${stated}」，但 ${key} 的现值读不出来` +
            `（git config 里没有这条？1102 起介质落点只存这两个配置键）——**读不到真值按 fail-closed 报红**，不许当成「没有这项检查」放过`);
          continue;
        }
        if (normMediaPath(stated) !== normMediaPath(truth)) {
          bad++;
          issues.push(`介质路径漂移：${where} 写「${stated}」，而 ${key} 现值＝「${truth}」。` +
            `换介质/换盘符一律只改那条 git config，文档**别抄值**——改成现读指针「\`git config --get ${key}\`」` +
            `（1106 定；11-06 那次换盘就是这两处抄件当场漂的）`);
        }
      }
    });
  }
  stats.mediaPathClaims = hits;
  stats.mediaPathClaimsBad = bad;
  stats.mediaPathPointers = pointers;
  if (real && pointers === 0) {
    issues.push('介质路径现读门在真实工作空间里一条现读指针都没找到（规则文档应至少有一处写 `git config --get publishcenter.usbPath`）' +
      '——短语被改写或那本册子被搬走了，不许静默当成「文档里没提介质」通过');
  }
  if (!real && hits === 0 && pointers === 0) notes.push('本夹具没有介质路径命中（夹具属正常；真实工作空间里 0 现读指针会报红）');
}

// ---------------------------------------------------------------- AGENTS 命令引用体检（1103 加）
// AGENTS.md 是每会话必读面，它反引号点名的脚本/配置必须真实可解析——册首口径卡有同名闸门
// （check_book_toc.js），AGENTS 本体此前只靠人工审计；判据同源（lib/card-commands）。
function checkAgentsCommands(root, agPath, issues) {
  if (!fs.existsSync(agPath)) return;   // AGENTS 缺失由 check_instruction_load 那条 must 线管
  const lines = fs.readFileSync(agPath, 'utf8').split(/\r?\n/);
  const miss = missingCommands(root, lines);
  if (miss.length) {
    issues.push(`AGENTS.md 引用了找不到的脚本：${miss.join(' / ')}——每会话必读面的命令失真（解析序见 lib/card-commands.js；文件名/现行任务名放反引号、占位符含 <…> 或 YYYYMMDD 的词自动跳过）`);
  }
}

// ---------------------------------------------------------------- 主流程
function runChecks(root, opts = {}) {
  const wiring = opts.wiring || WIRING;
  const real = !!opts.real;
  const issues = [];
  const notes = [];
  const stats = {};
  const agPath = path.join(root, 'AGENTS.md');
  const docs = ruleDocs(root);
  stats.docs = docs.length;
  if (!docs.length) {
    return { issues: [`在 ${root} 下没找到任何规则文档（AGENTS.md / 规范\\*.md / skill 的 SKILL.md）——根目录给错了？`], notes, stats };
  }
  const index = indexWorkspace(root);
  checkScriptRefs(root, docs, index, issues, notes, stats);
  checkPathRefs(root, docs, issues, notes, stats);
  checkLineRefs(root, docs, issues, notes, stats);
  checkScriptOrphans(root, docs, issues, notes, stats);
  checkAliasTable(root, agPath, docs, issues, notes, stats);
  checkSectionRefs(root, agPath, docs, issues, notes, stats);
  checkBookSectionRefs(root, agPath, issues, notes, stats);
  checkCountsAndNames(root, agPath, issues, stats, wiring);
  checkNumericClaims(root, docs, issues, notes, stats, real);
  checkMediaPathClaims(root, docs, issues, notes, stats, real);
  checkAgentsCommands(root, agPath, issues);
  if (stats.refsScanned === 0 && stats.aliasRows === undefined) {
    issues.push('既没解析出脚本引用、也没解析出别名表——解析器失效了，不许当成「没有这项检查」通过');
  }
  return { issues, notes, stats };
}

function report(label, r) {
  console.log(`\n===== ${label} =====`);
  console.log(`  文档 ${r.stats.docs} 个（AGENTS.md / 规范 / skill / 模块说明）；脚本引用 ${r.stats.refsScanned ?? '-'} 个；` +
    `路径引用 ${r.stats.pathRefs ?? '-'} 个（悬空 ${r.stats.pathRefsBad ?? 0}）；` +
    `别名表 ${r.stats.aliasRows ?? '-'} 行 / ${r.stats.aliases ?? '-'} 个别名；节名引用 ${r.stats.sectionRefs ?? '-'} 个；` +
    `接线清单 ${r.stats.wiringCount} 处（文档声明 ${r.stats.wiringStated ?? '未找到'}）；skill ${r.stats.skills ?? '-'} 个`);
  if (r.stats.toolScripts !== undefined || r.stats.pipeScripts !== undefined) {
    const one = (label2, n, o, fresh, only) =>
      `${label2} ${n ?? 0} 个脚本，孤儿 ${o ?? 0} 个（宽限期内 ${fresh ?? 0}、只写在 README 的 ${only ?? 0}）`;
    console.log(`  反向核对：${one('工具脚本\\', r.stats.toolScripts, r.stats.orphans, r.stats.toolScriptsFresh, r.stats.toolScriptsOnlyReadme)}`);
    console.log(`            ${one('publish-pipeline/scripts\\', r.stats.pipeScripts, r.stats.pipeOrphans, r.stats.pipeScriptsFresh, r.stats.pipeScriptsOnlyReadme)}` +
      `；引用面 ${(r.stats.corpusChars / 1024 / 1024).toFixed(1)} MB`);
  }
  if (r.stats.lineRefs !== undefined) {
    console.log(`  行号引用 ${r.stats.lineRefs} 处，其中已腐烂（超出文件长度）${r.stats.lineRefsRotten ?? 0} 处`);
  }
  if (r.stats.numClaims !== undefined) {
    console.log(`  数字断言：探针命中 ${r.stats.numClaims} 处，其中不一致 ${r.stats.numClaimsBad} 处（真值源＝platforms.js / 规范\\*.md / 写法册小节）`);
  }
  if (r.stats.mediaPathClaims !== undefined) {
    console.log(`  介质路径：字面赋值 ${r.stats.mediaPathClaims} 处（与 git config 现值不符 ${r.stats.mediaPathClaimsBad} 处）；` +
      `现读指针 ${r.stats.mediaPathPointers} 处（真值源＝git config publishcenter.{usb,backup}Path）`);
  }
  if (!r.issues.length) console.log('  ✅ 全部一致');
  else {
    console.log(`  ❌ 发现 ${r.issues.length} 处不一致：`);
    r.issues.forEach((s, i) => console.log(`   ${String(i + 1).padStart(2)}. ${s}`));
  }
  if (r.notes && r.notes.length) {
    console.log(`  ℹ ${r.notes.length} 条提示（退役别名、宽限期脚本等，不算问题）：`);
    r.notes.slice(0, 20).forEach((s) => console.log(`     · ${s}`));
    if (r.notes.length > 20) console.log(`     · …… 另有 ${r.notes.length - 20} 条同类提示`);
  }
  return r;
}

if (SELFTEST) {
  // 正反自测：合成最小夹具（不看真实工作空间），断言 3 个反例都报红、1 个干净夹具报绿
  const FIX = path.join(WS, '临时文件', '_cdr_fixture');
  const build = (name, { scriptRef, aliasTerm, aliasWhere, wiringCount, wiringStatedCn, sectionRef, orphanAgeDays, pad, claims, rosterLine }) => {
    const root = path.join(FIX, name);
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(path.join(root, '规范'), { recursive: true });
    fs.mkdirSync(path.join(root, 'publish-pipeline', 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(root, '.workbuddy', 'skills', 'demo-skill'), { recursive: true });
    // 一个真实存在的脚本 + 一个真的会被引用的目录
    fs.writeFileSync(path.join(root, 'publish-pipeline', 'scripts', 'real.js'), '// real\n');
    fs.writeFileSync(path.join(root, '.workbuddy', 'skills', 'demo-skill', 'SKILL.md'),
      `# demo\n用法 \`scripts/real.js\`\n${sectionRef || '见 AGENTS.md「存在的节」'}\n`);
    // 接线清单对应的小文件（wiringCount 个）
    const wiring = [];
    for (let i = 0; i < wiringCount; i++) {
      const rel = `publish-pipeline/scripts/w${i}.js`;
      fs.writeFileSync(path.join(root, rel.replace(/\//g, path.sep)), '// w\n');
      wiring.push({ id: `w${i}`, file: rel, perPlatform: false });
    }
    // 别名线索：target=写在声明目标里（正常）；elsewhere=写进另一本册子（指错文件）
    fs.writeFileSync(path.join(root, '规范', 'x.md'), aliasWhere === 'elsewhere' ? `# x\n${aliasTerm}\n` : '# x\n');
    fs.writeFileSync(path.join(root, '规范', 'y.md'), aliasWhere === 'target' ? `# y\n${aliasTerm}\n` : '# y\n其它内容\n');
    fs.mkdirSync(path.join(root, 'publish-pipeline', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(root, 'publish-pipeline', 'rules', 'section-aliases.json'),
      JSON.stringify({ version: 1, rows: [{ terms: [aliasTerm], right: '`规范/y.md`' }] }, null, 2) + '\n');
    // 数字断言门的「真值源」夹具：platforms.js 的条目数、写法册的 ^### 3. 小节数
    if (claims) {
      if (claims.platforms) {
        const ad = path.join(root, 'publish-pipeline', 'auth-manager');
        fs.mkdirSync(ad, { recursive: true });
        let body = 'module.exports = {\n';
        for (let i = 0; i < claims.platforms; i++) body += `  p${i}: { label: '平台${i}' },\n`;
        fs.writeFileSync(path.join(ad, 'platforms.js'), body + '};\n');
      }
      if (claims.sections) {
        let s = '# 写法册（夹具）\n';
        for (let i = 1; i <= claims.sections; i++) s += `### 3.${i} 平台${i}\n\n`;
        fs.writeFileSync(path.join(root, '规范', '各平台写法规范.md'), s);
      }
    }
    const ag = [
      '# AGENTS.md', '',
      '**旧节名 → 新位置（别名表）**：正本见 `publish-pipeline/rules/section-aliases.json`。',
      '',
      '## 存在的节', '',
      `本次由五处扩为${wiringStatedCn}处接线。`, '',
      'skill 目录：`.workbuddy\\skills\\demo-skill`（夹具里必须提一句，否则 C3 会报漏登记）。',
      // C3 收紧后（0925）：光在正文提一句不算登记，必须落在「现役（…」引导语到句号之间那一段里
      rosterLine === undefined
        ? '- **skill 归档约定（现役清单的登记正本在这一行）**：现役（家数现算）：`demo-skill`。'
        : rosterLine,
      // 实测记录（0924，**不是用例**）：曾在这里放一行「库外路径豁免：`C:\Users\x\.qoder\memory\a.md`、
      //   `.zcode/config.json`、`%APPDATA%\com.qoder.app.stable\main.sqlite`」想当 PATH_OUTSIDE 的反向用例，
      //   探针（临时文件/probe_path_outside_20260924.py：把豁免改成永不命中再跑 --selftest）证明
      //   **「干净夹具」依然全绿**＝这三种形态在采集阶段就被剔掉了（盘符绝对路径栽在 prev 边界、
      //   点开头目录与 %APPDATA% 后的串栽在下面的「枚举写法」形态过滤），根本到不了豁免表。
      //   ⇒ 别在这里挂库外路径豁免（挂了也不生效，还给人一种"被测到了"的假凭据）；
      //     PATH_OUTSIDE 只对**斜杠形式的仓外相对路径**有意义（如 `桌面/x.md`、`Lib/…`）。
      scriptRef, '',
      claims && claims.text ? claims.text : '', '',
    ].join('\n');
    let agTxt = ag + (pad ? '\n' + '填充'.repeat(Math.ceil(pad / 2)) : '');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), agTxt);
    if (orphanAgeDays !== undefined) {
      // 造一个躺在 工具脚本\ 里、没有任何地方引用的脚本，mtime 拨到 orphanAgeDays 天前
      const td = path.join(root, '工具脚本');
      fs.mkdirSync(td, { recursive: true });
      const f = path.join(td, 'orphan_tool.js');
      fs.writeFileSync(f, '// 没有任何文档或代码提到我\n');
      const when = new Date(Date.now() - orphanAgeDays * 86400000);
      fs.utimesSync(f, when, when);
    }
    return { root, wiring };
  };

  let pass = 0, fail = 0;
  const expect = (name, r, wantFail) => {
    const ok = wantFail ? r.issues.length > 0 : r.issues.length === 0;
    console.log(`  ${ok ? 'OK  ' : 'FAIL'}  ${name}：期望${wantFail ? '报红' : '报绿'}，实得 ${r.issues.length} 条问题`);
    if (!ok && !wantFail) r.issues.slice(0, 3).forEach((s) => console.log('        ' + s));
    if (!ok && wantFail) console.log('        （没报出来＝断言是瞎的）');
    ok ? pass++ : fail++;
  };
  console.log('=== check_doc_refs 正反自测 ===');

  console.log('\n-- 反例 1：悬空脚本引用 --');
  {
    const f = build('dangling', { scriptRef: '用法 `scripts/nope.js`', aliasTerm: '甲', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三' });
    expect('引用了不存在的脚本必须报红', runChecks(f.root, { wiring: f.wiring }), true);
  }
  console.log('\n-- 反例 2：别名指错文件（正文在另一本册子里） --');
  {
    const f = build('alias', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '乙', aliasWhere: 'elsewhere', wiringCount: 3, wiringStatedCn: '三' });
    expect('别名指向的目标里没有、别的册子里却有 必须报红', runChecks(f.root, { wiring: f.wiring }), true);
  }
  console.log('\n-- 反例 3：处数与清单不符 --');
  {
    const f = build('count', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '丙', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '七' });
    expect('处数不一致必须报红', runChecks(f.root, { wiring: f.wiring }), true);
  }
  console.log('\n-- 反例 4：引用 AGENTS.md 里不存在的节名（拆册断链） --');
  {
    const f = build('section', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '戊', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三', sectionRef: '见 AGENTS.md「已搬走的节」两节' });
    expect('节名在 AGENTS.md 全文 0 命中必须报红', runChecks(f.root, { wiring: f.wiring }), true);
  }
  console.log('\n-- 反例 5：工具脚本\\ 里放着满宽限期的孤儿脚本（0920 新增的反向断言） --');
  {
    const f = build('orphan_old', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '己', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三', orphanAgeDays: 30, pad: 120000 });
    const r = runChecks(f.root, { wiring: f.wiring });
    expect('30 天无人引用的脚本必须报红', r, true);
    const hitOrphan = r.issues.some((s) => /孤儿脚本.*orphan_tool\.js/.test(s));
    console.log(`  ${hitOrphan ? 'OK  ' : 'FAIL'}  报红原因确实是「孤儿脚本」而不是别的：${hitOrphan}`);
    hitOrphan ? pass++ : fail++;
  }
  console.log('\n-- 反例 6：刚落地的新脚本只提示、不报红（宽限期，别拦别的会话） --');
  {
    const f = build('orphan_new', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '庚', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三', orphanAgeDays: 1, pad: 120000 });
    const r = runChecks(f.root, { wiring: f.wiring });
    expect('1 天大的新脚本必须放行（报绿）', r, false);
    const noted = r.notes.some((s) => /宽限期.*orphan_tool\.js/.test(s));
    console.log(`  ${noted ? 'OK  ' : 'FAIL'}  放行同时要给一条提示（不许静默）：${noted}`);
    noted ? pass++ : fail++;
  }
  console.log('\n-- 反例 7：引用面采集失效时必须报红，不许静默当成「都没问题」 --');
  {
    const f = build('orphan_blind', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '辛', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三', orphanAgeDays: 30 });
    expect('不填引用面（总字符 <50000）必须报红', runChecks(f.root, { wiring: f.wiring }), true);
  }
  console.log('\n-- 反例 16：候选脚本之间的互相引用必须算数（1105：以前整份跳过 ⇒ B 被冤枉成孤儿） --');
  {
    const f = build('orphan_crossref', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '子', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三', orphanAgeDays: 30, pad: 120000 });
    const td = path.join(f.root, '工具脚本');
    fs.writeFileSync(path.join(td, 'runner.js'), '// 调用 orphan_tool.js 干活\n');
    const selfOnly = path.join(td, 'selfonly.js');
    fs.writeFileSync(selfOnly, '// selfonly.js 只提自己\n');
    const old = new Date(Date.now() - 30 * 86400000);
    fs.utimesSync(selfOnly, old, old);
    const r = runChecks(f.root, { wiring: f.wiring });
    const crossStillOrphan = r.issues.some((s) => /孤儿脚本.*orphan_tool\.js/.test(s));
    console.log(`  ${!crossStillOrphan ? 'OK  ' : 'FAIL'}  runner.js 提到 orphan_tool.js 后不再算孤儿`);
    crossStillOrphan ? fail++ : pass++;
    const selfOrphan = r.issues.some((s) => /孤儿脚本.*selfonly\.js/.test(s));
    console.log(`  ${selfOrphan ? 'OK  ' : 'FAIL'}  只提自己的脚本仍算孤儿（自引用不算引用）`);
    selfOrphan ? pass++ : fail++;
  }
  console.log('\n-- 反例 13：skill 只以「未登记」身份被点名，老判据 ag.includes(名) 会误判已登记（0925 实测漏过一次） --');
  {
    const f = build('roster_prose_only', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '癸', aliasWhere: 'target',
      wiringCount: 3, wiringStatedCn: '三',
      rosterLine: '- **skill 归档约定**：现役（家数现算）：`别的-skill`。本轮实测 demo-skill 未登记，属盲区。' });
    const r = runChecks(f.root, { wiring: f.wiring });
    expect('名字出现在正文但不在现役清单段，必须报红', r, true);
    const hitC3 = r.issues.find((s) => s.includes('现役清单段') && s.includes('demo-skill'));
    console.log(`  ${hitC3 ? 'OK  ' : 'FAIL'}  报红原因确实是「现役清单段漏登记」而不是别的：` + (hitC3 ? '命中' : '实得 ' + r.issues.join(' || ')));
    hitC3 ? pass++ : fail++;
  }
  console.log('\n-- 反例 14：现役清单行整行没了 ⇒ 判「定位失败」，不许静默当成都没问题 --');
  {
    const f = build('roster_unparsable', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '丑', aliasWhere: 'target',
      wiringCount: 3, wiringStatedCn: '三', rosterLine: '- skill 归档约定的长取证在 规范/记忆与规则维护.md（这行没有名单）' });
    const r = runChecks(f.root, { wiring: f.wiring });
    expect('清单段切不出必须报红', r, true);
    const hitLoc = r.issues.find((s) => s.includes('C3 现役清单段定位失败'));
    console.log(`  ${hitLoc ? 'OK  ' : 'FAIL'}  报红原因确实是「定位失败」：` + (hitLoc ? '命中' : '实得 ' + r.issues.join(' || ')));
    hitLoc ? pass++ : fail++;
  }
  console.log('\n-- 反例 8：文档写的平台数 ≠ platforms.js 实测（0922 漂移审计新增的数字门） --');
  {
    const f = build('num_bad', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '壬', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三',
      claims: { platforms: 3, sections: 4, text: '发布中心现 7 平台，写法册 4 个小节。' } });
    const r = runChecks(f.root, { wiring: f.wiring });
    expect('平台数写错必须报红（小节数写对应报绿的那半条不能误报）', r, true);
    const hitNum = r.issues.some((s) => /数字断言漂移.*现 7 平台/.test(s));
    const noFalse = !r.issues.some((s) => /数字断言漂移.*个小节/.test(s));
    console.log(`  ${hitNum ? 'OK  ' : 'FAIL'}  报红的正是错的那条数（平台 7≠3）：${hitNum}`);
    hitNum ? pass++ : fail++;
    console.log(`  ${noFalse ? 'OK  ' : 'FAIL'}  对得上的「4 个小节」没被误报：${noFalse}`);
    noFalse ? pass++ : fail++;
  }
  console.log('\n-- 反例 9：真值源读不出来时必须报红，不许静默跳过 --');
  {
    const f = build('num_blind', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '癸', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三',
      claims: { text: '发布中心现 3 平台。' } });   // 故意不建 platforms.js
    const r = runChecks(f.root, { wiring: f.wiring });
    expect('测不出真值必须报红（不是「没有这项检查」）', r, true);
    const hitBlind = r.issues.some((s) => /数字断言无法实测/.test(s));
    console.log(`  ${hitBlind ? 'OK  ' : 'FAIL'}  报红原因是「无法实测」：${hitBlind}`);
    hitBlind ? pass++ : fail++;
  }
  console.log('\n-- 正例 2：三处数字断言都与实测一致 --');
  {
    const f = build('num_ok', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '子', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三',
      claims: { platforms: 3, sections: 4, text: '发布中心现 3 平台、15 个接入平台（笔误示意同一条数）……' } });
    // 上一条故意混一个 15 个接入平台 → 应当报红；这里换成全对的文本再跑一次
    const g = build('num_ok2', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '子', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三',
      claims: { platforms: 3, sections: 4, text: '发布中心现 3 平台，写法册 4 个小节，规范现 3 册。' } });
    expect('「3 个接入平台」这种错的仍要拦（夹具里同句混了 15）', runChecks(f.root, { wiring: f.wiring }), true);
    expect('平台/册/小节三处都与实测一致必须报绿', runChecks(g.root, { wiring: g.wiring }), false);
  }
  console.log('\n-- 反例 17（1106 加）：文档抄的介质落点与 git config 现值不符（11-06 换盘当场漂的那两处） --');
  {
    const docLine = '# z\n落点：`publishcenter.usbPath` ＝ `X:\\handoff\\git\\P.git`（换介质只改这条配置）。\n' +
      '指针写法：`git config --get publishcenter.usbPath`\n';
    const f = build('media_drift', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '寅', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三' });
    fs.writeFileSync(path.join(f.root, '规范', 'z.md'), docLine);
    const run = (truth) => { process.env.QODER_MEDIA_PUBLISHCENTER_USBPATH = truth; return runChecks(f.root, { wiring: f.wiring }); };
    const rBad = run('Y:/other/git/P.git');
    expect('文档盘符与现值不同必须报红', rBad, true);
    const hitDrift = rBad.issues.some((s) => /介质路径漂移/.test(s));
    console.log(`  ${hitDrift ? 'OK  ' : 'FAIL'}  报红原因是「介质路径漂移」而不是别的：${hitDrift}`);
    hitDrift ? pass++ : fail++;
    expect('现值与文档一致（反斜杠与斜杠、结尾多一道算同一条）必须报绿', run('X:\\handoff\\git\\P.git\\'), false);
    const rBlind = run('');
    expect('现值读不出来必须报红（fail-closed，不是「没这项检查」）', rBlind, true);
    const hitBlind2 = rBlind.issues.some((s) => /介质路径断言无法实测/.test(s));
    console.log(`  ${hitBlind2 ? 'OK  ' : 'FAIL'}  报红原因是「无法实测」：${hitBlind2}`);
    hitBlind2 ? pass++ : fail++;
    delete process.env.QODER_MEDIA_PUBLISHCENTER_USBPATH;
  }
  console.log('\n-- 反例 10：文档里的路径引用不存在（断言 A2，0922 新增） --');
  {
    const f = build('path_dangling', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '丑', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三' });
    fs.writeFileSync(path.join(f.root, '规范', 'z.md'), '# z\n见 `产物库/文档/不存在的东西.md` 一节\n');
    expect('悬空路径引用必须报红', runChecks(f.root, { wiring: f.wiring }), true);
  }
  console.log('\n-- 反例 11：模块说明文件里的悬空路径（证明它进了扫描面） --');
  {
    const f = build('module_doc', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '寅', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三' });
    fs.writeFileSync(path.join(f.root, 'publish-pipeline', 'README.md'), '# readme\n见 `产物库/文档/不存在.md`\n');
    const r = runChecks(f.root, { wiring: f.wiring });
    expect('模块 README 里的悬空路径必须报红', r, true);
    const hitDoc = r.issues.some((s) => /悬空路径引用.*publish-pipeline\/README\.md/.test(s));
    console.log(`  ${hitDoc ? 'OK  ' : 'FAIL'}  报红位置确实指向模块 README（＝它真在扫描面里）：${hitDoc}`);
    hitDoc ? pass++ : fail++;
  }
  console.log('\n-- 反例 12：行号引用超出文件长度（断言 A3） --');
  {
    const f = build('line_rot', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '卯', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三' });
    fs.writeFileSync(path.join(f.root, '规范', 'z.md'), '# z\n见 `scripts/real.js:9999` 那段\n');
    expect('行号超出文件长度必须报红', runChecks(f.root, { wiring: f.wiring }), true);
  }
  console.log('\n-- 反例 15（1103 加）：AGENTS 命令引用失真 --');
  {
    // checkScriptRefs 只认 scripts/ 前缀的引用——裸命令词 `no_such_tool_zz.py` 是 AGENTS 命令体检独有的捕捉面
    const f = build('agents_cmd', { scriptRef: '起班前跑 `no_such_tool_zz.py` 校验再发布。', aliasTerm: '辛', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三' });
    const r = runChecks(f.root, { wiring: f.wiring });
    expect('AGENTS 引用不存在的命令必须报红', r, true);
    const hitCmd = r.issues.some((s) => /AGENTS\.md 引用了找不到的脚本/.test(s));
    console.log(`  ${hitCmd ? 'OK  ' : 'FAIL'}  报红原因确实是「AGENTS 命令失真」：${hitCmd}`);
    hitCmd ? pass++ : fail++;
  }
  {
    const f = build('agents_cmd_ok', { scriptRef: '先 `scripts/real.js --check <YYYYMMDD>` 再发布。', aliasTerm: '壬', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三' });
    expect('真实脚本带占位符 flags 必须报绿', runChecks(f.root, { wiring: f.wiring }), false);
  }

  console.log('\n-- 正例 3：枚举与占位写法不得被当成路径（假警报会把门禁关掉） --');
  {
    const f = build('enum_ok', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '辰', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三' });
    fs.writeFileSync(path.join(f.root, '规范', 'z.md'),
      '# z\n核心脚本 `a.js/b.js/c.py`、扩展名 `.py/.js`、占位 `batchNN.json`、`.../x.py` 都不是路径\n');
    expect('枚举/占位写法必须放行（报绿）', runChecks(f.root, { wiring: f.wiring }), false);
  }
  console.log('\n-- 正例：干净夹具 --');
  {
    const f = build('clean', { scriptRef: '用法 `scripts/real.js`', aliasTerm: '丁', aliasWhere: 'target', wiringCount: 3, wiringStatedCn: '三' });
    expect('一致的夹具必须报绿', runChecks(f.root, { wiring: f.wiring }), false);
  }
  fs.rmSync(FIX, { recursive: true, force: true });
  console.log(`\n自测结果：${pass}/${pass + fail} ${fail ? '❌ 有反例没被拦住' : '✅ 全绿'}`);
  process.exit(fail ? 1 : 0);
}

const r = report(`规则↔代码↔脚本 引用一致性：${WS}`, runChecks(WS, { real: true }));
console.log(`\n接线处清单（唯一正本在本脚本 WIRING，文档里的数字由它断言）：共 ${WIRING_COUNT} 处`);
WIRING.forEach((w, i) => console.log(`   ${String(i + 1).padStart(2)}. ${w.id.padEnd(14)} ${w.file}`));
process.exit(r.issues.length ? 1 : 0);
