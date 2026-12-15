#!/usr/bin/env node
// check_hardcoded_root.js —— 「工作空间可搬迁性」门禁（0922 M0）
//
// 断言：**发布链路**里的代码不得出现指向具体工作空间目录的绝对路径（`D:[\/]WorkbuddyWorkSpace`）。
//
// 为什么要有这道门：写死的绝对路径是**静默**故障——复制一份工作空间或改个目录名之后，
//   `md2batch.py` 会读老空间的 md、把批次 JSON 写回老空间 input/；`media_publish.js` 会读老空间的
//   文章与台账（它可真金白银发媒体）；`config.json` 的 chromePath 让副本启动老空间的 chrome.exe。
//   全程零报错。这正是 AGENTS.md「规则必须可机器校验」「配置类静默降级」反复点名的失败模式。
//
// 两级判定（不是"扫到就拦"——历史探针与文档里的路径有正当理由，但**必须显式豁免、不许静默放过**）：
//   【硬】发布链路（publish-pipeline/ runtime/ .workbuddy/skills/ .zcode/ 根级脚本与配置）
//        —— 命中即红，除非在 WHITELIST 里且写明了理由（豁免会逐条打印出来，看得见）。
//   【软】其余（工具脚本/ 产物库/ 知识库/ 文档、记忆、归档）—— 只统计与提示，不判负。
//
// 三处必须保留字面量的（见 WHITELIST 注释）：路径自适应脚本的"开发机路径"常量、安全解压器的
//   `-Root` 默认值、以及 ZCode 钩子配置（相对路径能否被 CLI 接受未验证，盲改会让规则守卫静默失效）。
//
// 排除：node_modules / .git / __pycache__ / 归档与文档目录 / 运行状态（profiles、auth-state、
//   input、out）/ progress*.json 与 VERSION.json（历史 url 与版本记录）。
// 跳过注释行（// # * REM :: <!--）与 JSON 的 `_xxxNote` 说明键——否则会把"记录某日修过 bug"的
//   注释报成违规，逼人来手删取证痕迹（0915-0922 已有多处这种注释）。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\check_hardcoded_root.js [--verbose]
//   runtime\node\node.exe publish-pipeline\scripts\check_hardcoded_root.js --selftest
//
// 退出码：0=硬为 0（软命中只提示）／1=硬命中或豁免文件消失或 OS 侧登记指向不存在的路径。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

// 只认「盘符 + 工作空间名」这种**绝对路径**形态。
// ⚠ 不要放宽成裸的 WorkbuddyWorkSpace：打包/迁移脚本里有大量 `WorkbuddyWorkSpace-V<N>.zip`
//   这类**文件名约定**（合法），裸串会把它们全报成违规，门禁立刻没人信。
// ⚠ 名字**不写死**：2026-10-20 根目录从 WorkbuddyWorkSpace 改成 PublishCenter，如果这里
//   继续只认旧名，门禁会在改名当天变成「永远绿」——正是它本来要防的静默失效。
//   旧名保留在名单里：历史包/旧文档/客户机约定路径里的旧名仍然算命中。
const ROOT_NAME = path.basename(path.resolve(__dirname, '..', '..'));
// 1029 G5：工作空间被复制成别的名字时，ROOT_NAME 变了，代码里残留的 D:/path/to/workspace 不再命中；
// 换盘符（E:）也漏。名单固定带上历史正名，盘符不限定。
const ROOT_NAMES = [...new Set([ROOT_NAME, 'PublishCenter', 'WorkbuddyWorkSpace'])];
const NAME_ALT = ROOT_NAMES.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
const HIT_RE = new RegExp('[A-Za-z]:[\\\\/](?:' + NAME_ALT + ')(?![\\w-])', 'i');

// 1214：源码里的转义字面量（`const ROOT = '<盘>:\\PublishCenter'`）此前漏检——正则要求盘符后
//   紧跟一个反斜杠再撞名字，而转义写法有两个连续反斜杠。先把 2+ 个连续反斜杠归一成单反斜杠再匹配；
//   只影响判据，不改原行文本/报告内容。UNC 与文件名约定不受影响（正则仍要求盘符+工作空间名）。
function normalizedForHit(s) {
  return String(s).replace(/\\{2,}/g, '\\');
}

const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.py', '.bat', '.cmd', '.ps1', '.vbs', '.sh', '.json']);

// 目录级排除（相对工作空间根，一律用 posix 斜杠比较）
const EXCLUDE_DIR_RE = [
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.git(\/|$)/,
  /(^|\/)__pycache__(\/|$)/,
  /^_archive\//,
  /^产物库\//,
  /^知识库\//,
  /^临时文件\//,
  /^导出整体包\//,
  /^发布更新包\//,
  /^\.workbuddy\/memory\//,
  // 0924 删 `/^\.workbuddy\/zcode-memory\//`：该目录已不存在——Agent 记忆库正本迁到
  //   产物库/文档/Agent记忆库/，而表里已有的 `/^产物库\//` 覆盖它。留着命中不到的排除项＝假配置。
  /^\.workbuddy\/zcode-backup\//,
  /^publish-pipeline\/profiles\//,
  /^publish-pipeline\/auth-state\//,
  /^publish-pipeline\/input\//,
  /^publish-pipeline\/out\//,
  /^publish-pipeline\/update-packages\//,
  /^publish-pipeline\/_update-backup\//,
];

// 文件级排除：历史数据（progress 的历史 url）、版本流水（changes 文本）
const EXCLUDE_FILE_RE = [
  /^publish-pipeline\/progress.*\.json$/,
  /^publish-pipeline\/VERSION\.json$/,
];

// 【硬】范围：发布链路。根级脚本与配置也算（它们是入口）
const HARD_RE = [
  /^publish-pipeline\//,
  /^runtime\//,
  /^\.workbuddy\/skills\//,
  /^\.zcode\//,
  /^[^/]+\.(bat|cmd|ps1|js|mjs|cjs|py|json)$/,
];

// 已知豁免：**精确路径 → 理由**。理由必写，且逐条打印——豁免要看得见，不许静默放过。
const WHITELIST = {
  'publish-pipeline/scripts/apply_update_package.py':
    'DEV_WS 常量是「开发机路径」的**定义处**——apply 的路径自适应正是拿它去改写目标机；删掉这套机制就没有输入（见该文件头注第 4 条）',
  'publish-pipeline/scripts/extract_full_package.ps1':
    '-Root 的默认值是**约定路径**，文件头明写「别改；非约定路径会告警」；目标机调用时可用 -Root 覆盖',
  'publish-pipeline/scripts/pull_geo_hotfix.ps1':
    '-WsRoot 默认值是**客户机约定路径**（与 extract 同性质，调用方可覆盖）；脚本本体给客户机现场跑、可从任意目录执行，$PSScriptRoot 不保证在工作空间内，反推法不成立（10-08 geo-1008 通道）',
  'publish-pipeline/scripts/wb_open_browser.ps1':
    '-RemoteWs 默认值是**客户机约定路径**（与 pull_geo_hotfix 同性质，调用方可覆盖）：本脚本在公司机跑、拼的是下发给目标机的命令行，本机根路径反推法对它不成立（10-14 示例企业D弹窗通道）',
  'publish-pipeline/scripts/pull_rules.ps1':
    '-WsRoot 默认值是**客户机约定路径**（与 pull_geo_hotfix 同性质，-WsRoot 可覆盖）；它的任务动作由注册器写死完整路径，脚本本体在客户机现场跑（11-02 规则快车道）',
  'publish-pipeline/scripts/install_rules_pull_task.ps1':
    '-WsRoot 默认值是**客户机约定路径**（同上）；这是客户机上的一次性注册器，公司机跑会被 DeployHttp 防呆直接拒绝（11-02 规则快车道）',
  'publish-pipeline/scripts/example_a_push_latest.ps1':
    '`$remoteWs` 是**示例企业A机那台固定部署根**（不是本机工作空间）：本机的 meshc/node 已按 $PSScriptRoot 反推，只剩这一处「另一台机」的字面量，反推法产不出它（11-02 示例企业A机每夜推）',
  'publish-pipeline/scripts/rename_channel_tasks_cutover.ps1':
    '$wsRoot 映射表（脚本内联）是**两台目标外部机各自的固定部署根**——都是「另一台机」的约定路径，不是本机工作空间：本脚本在公司机跑、拼的是下发给目标机的命令行，本机 $PSScriptRoot 反推法产不出它（11-03 任务改名切换）',
  'publish-pipeline/scripts/migration_plan.py':
    'copyFirst.then 是**给人读的一句指引**，说的是新机按约定落在这个根（不是本脚本的读写路径：本脚本一律从 --packages/--apply 与自身位置解析）；它描述的是「另一台机」的约定根，反推法在本机跑时产不出它（11-02 迁移交接）',
  'publish-pipeline/scripts/hotfix_publish.ps1':
    '字面量全是**下发给客户机的命令文本里的候选根**（here-string 里 $CustomerWsRoot 会先本地展开成参数值，再与旧名/现名并列探活）：脚本在公司机跑、定位的是「另一台机」的工作空间，且要兼容改名前的 <盘>:\\WorkbuddyWorkSpace 存量机，本机 $PSScriptRoot 反推法产不出它（11-07 热修车道，同 wb_open_browser 性质）',
  'publish-pipeline/scripts/restore_hotfix_backup.ps1':
    '1112 起两个字面量只是**候选探活根**（-WsRoot 已改成从 -PlanFile 反推、失败再按 <盘>:\\PublishCenter / <盘>:\\WorkbuddyWorkSpace 逐个 Test-Path，都失败即 exit 2 要求显式传参）；脚本本体给客户机现场跑、可从任意目录执行，$PSScriptRoot 不保证在工作空间内，反推法不成立（11-07 热修回滚登记，11-12 理由按候选根形态改写）',
  // 0924 删 `'\.zcode/config.json'` 这条豁免：宿主 ZCode 已卸载、该文件归档进 `_archive/202609/zcode-retired-20260924/`
  //   （不在扫描面）。将来若把 rule_guard 挂到新宿主，再按新宿主配置文件的路径与理由加回一条。
  // 1111 改名收尾：下面 4 个是「根目录引导件 / publish-pipeline 平行副本」——与上面
  //   publish-pipeline/scripts/ 下的同名正本同源同用途。改名时根副本被同步改写后，
  //   这些约定路径/跨机别名才第一次落到 HARD_RE 的扫描面上；按本节惯例逐条写明理由。
  'extract_full_package.ps1':
    '根目录的整体包安全解压引导件（随包分发，与 publish-pipeline/scripts/ 正本同源）。-Root 默认值＝目标机约定根，可由 -Root 覆盖；文件头明写「别改；非约定路径会告警」（11-11 改名后登记）',
  'publish-pipeline/apply_update_package.py':
    'publish-pipeline/ 下的平行副本：DEV_WS_ALIASES 是**跨机兼容别名表**（旧根 WorkbuddyWorkSpace + 新根 PublishCenter 都在），正是 apply 改写目标机路径的输入；删掉旧名会让尚未改名的客户机包失效（11-11 改名后登记）',
  'publish-pipeline/scripts/hotfix_publish.ps1':
    '`$CustomerWsRoot` 默认值是**客户机/目标机约定根**，可由参数覆盖；热修包拼的是目标机路径，不是本机读写路径（11-11 改名后同步）',
  'publish-pipeline/scripts/restore_hotfix_backup.ps1':
    '`$WsRoot` 默认值是**约定根**，可由参数覆盖；热修回滚同 hotfix_publish（11-11 改名后同步）',
  // 1214：HIT_RE 归一化转义反斜杠后首次命中的 6 处。前四个是「另一台机/目标机」的约定根，
  //   后两个是测试夹具的样例路径——都不是本机读写落点；逐条写明理由，豁免要看得见。
  'publish-pipeline/lib/remote-fetch.js':
    '`remoteRoot` 默认值是**客户机（另一台机）的约定根**，可由 opts.remoteRoot 覆盖；本机跑时由调用方传真实客户机根，反推法产不出它（1214 首次命中）',
  'publish-pipeline/scripts/fetch_remote_files.js':
    '`--remote-root` 默认值是**客户机约定根**（同 remote-fetch），可覆盖；本脚本在公司机跑、拼的是给客户机的命令行（1214 首次命中）',
  'publish-pipeline/scripts/export_migration_notes.py':
    '迁移说明模板里的 `<盘>:\\PublishCenter` 是**目标机约定根**（写给人看的部署指引，不是本脚本读写落点）；目标机可用参数/现读覆盖（1214 首次命中）',
  'publish-pipeline/scripts/make_full_package.py':
    '整体包内说明文本里的 `<盘>:\\PublishCenter` 是**目标机约定根**（打包时写给收包人看的安装指令，不是本机读写落点）；与 extract_full_package.ps1 同性质（1214 首次命中）',
  'publish-pipeline/scripts/test-stale-claims.js':
    '测试夹具故意写历史/现行路径（用来验「新旧口径并存」判据的路径存在性分支），不是代码读写落点（1214 首次命中）',
  'publish-pipeline/plugins/xlsx-preview/test/offline.test.mjs':
    '插件离线测试的「真实工作簿抽检」样例路径；文件不在则跳过，属可选手工抽检，不是运行时落点（1214 首次命中）',
};

function isCommentLine(line) {
  const s = line.trim();
  return (
    s.startsWith('//') ||      // js/ts
    s.startsWith('#') ||       // py/sh
    s.startsWith('*') ||       // 块注释续行
    s.startsWith('<!--') ||    // html
    s.startsWith('::') ||      // bat 注释
    /^rem\b/i.test(s)          // bat 注释
  );
}

// JSON 的说明键（本工作空间约定：_recycleNote / _pathsNote / _xxxNote）。这类键里写路径是在
// 记录"当初为什么要改"，属取证而不是配置——不跳会把注释从 JSON 里逼出去（JSON 又没别的注释语法）。
const JSON_NOTE_RE = /^\s*"[A-Za-z0-9_]*[Nn]ote"\s*:/;

// 【历史一次性】publish-pipeline/scripts/ 下某日的一次性生成器/探针/夹具 —— 与 工具脚本/ 同性质：
//   保留字面量以保住其"当时是怎么跑的"可复现性，改了反而破坏取证价值。
//   ⚠ 用**精确文件名**而不是通配（如 gen_*.py）：通配会把以后新增的活脚本一并吞掉，那就成了静默放过。
//   逐个列名 ⇒ 新文件默认落回【硬】而报红，fail-closed。哪天要再跑其中某个，先按 wsroot 改它。
//   0922：清单里 4 个（build-publish5-20260828 / md2items-toutiao / netease-publish-test /
//   recon-netease-editor）已随「零引用脚本归档」移出本目录（→ `_archive/202609/pipe-scripts-triage-0922/`），
//   对应条目同步删除——**条目指向不存在的文件＝纸面豁免**（豁免必须看得见、也必须对得上现实）。
//   ⚠ 若按归档说明把它们还原回 publish-pipeline/scripts/，**必须把对应行加回本表**，否则它们立刻命中【硬】。
const LEGACY_ONEOFF_REASON =
  '历史一次性脚本（不在每日发布链路上；链路＝md2batch.py → index.js → platforms/*.v4.js → ' +
  'collect_links.py → verify_guest_visibility.js，以及 .workbuddy/skills 下的回填/发媒体脚本）。' +
  '保留字面量以保住历史可复现性；若要用它，先按 wsroot 改成从自身位置反推。';
const LEGACY_ONEOFF = new Set([
  'publish-pipeline/build-0902-items.js',
  'publish-pipeline/build-0905-items.js',
  'publish-pipeline/scripts/gen_example_a_20260826.js',
  'publish-pipeline/scripts/gen_example_b_topics.py',
  'publish-pipeline/scripts/gen_example_b_2000_docx.py',
  'publish-pipeline/scripts/list_example_b_batch.py',
  'publish-pipeline/scripts/extract_example_b_doc.py',
  'publish-pipeline/scripts/apply_example_b_polish.py',
  'publish-pipeline/scripts/refresh_example_b_images.py',
  'publish-pipeline/scripts/tidy_batch_md.py',
  'publish-pipeline/scripts/md2docx_articles.py',
  'publish-pipeline/scripts/md2items-weixin.py',
  'publish-pipeline/scripts/preview_docx.py',
  'publish-pipeline/scripts/netease-live-test.js',
  'publish-pipeline/scripts/publish-xhs-draft.js',
  // 1111：publish-pipeline/_wsroot_/工具脚本/ 是 clone_workspace.py 生成的**历史平行副本**
  //   （与上面的历史一次性脚本同源同性质，整棵不在每日发布链路上）。同样逐条精确列名、
  //   不写通配：以后新增到该树的文件默认仍落回【硬】而报红，fail-closed。
  'publish-pipeline/_wsroot_/工具脚本/_check_work.py',
  'publish-pipeline/_wsroot_/工具脚本/_copy_event_imgs_0914.py',
  'publish-pipeline/_wsroot_/工具脚本/_fest_map.py',
  'publish-pipeline/_wsroot_/工具脚本/_fixblanks45.py',
  'publish-pipeline/_wsroot_/工具脚本/_resume_example_b_pub.py',
  'publish-pipeline/_wsroot_/工具脚本/_unhash22.py',
  'publish-pipeline/_wsroot_/工具脚本/build_cz.py',
  'publish-pipeline/_wsroot_/工具脚本/calibrate_backend_url_0916.js',
  'publish-pipeline/_wsroot_/工具脚本/check_icons_0914.py',
  'publish-pipeline/_wsroot_/工具脚本/example_b_assert_variant_0915.py',
  'publish-pipeline/_wsroot_/工具脚本/example_b_probe_wx_digest.js',
  'publish-pipeline/_wsroot_/工具脚本/example_b_verify_live_0915.js',
  'publish-pipeline/_wsroot_/工具脚本/gen_example_b_geo_list_v2_0909.py',
  'publish-pipeline/_wsroot_/工具脚本/gen_icons.js',
  'publish-pipeline/_wsroot_/工具脚本/gen_example_d_geo_list_0920.py',
  'publish-pipeline/_wsroot_/工具脚本/gen_example_d_geo_list_5000_0924.py',
  'publish-pipeline/_wsroot_/工具脚本/geo_diag_260913.js',
  'publish-pipeline/_wsroot_/工具脚本/inspect_auth_state3_0915.js',
  'publish-pipeline/_wsroot_/工具脚本/koubo_gen_0911.py',
  'publish-pipeline/_wsroot_/工具脚本/koubo_qa_0911.py',
  'publish-pipeline/_wsroot_/工具脚本/ld-merge-switch-1009/switch-ld-merge-1009.ps1',
  'publish-pipeline/_wsroot_/工具脚本/media_plan_0915.py',
  'publish-pipeline/_wsroot_/工具脚本/meshc.ps1',
  'publish-pipeline/_wsroot_/工具脚本/meshcentral-upgrade-compare.ps1',
  'publish-pipeline/_wsroot_/工具脚本/netease_cleanup.js',
  'publish-pipeline/_wsroot_/工具脚本/opencode-package/deploy/setup.ps1',
  'publish-pipeline/_wsroot_/工具脚本/opencode-package/tests/test_company_form.ps1',
  'publish-pipeline/_wsroot_/工具脚本/opencode-package/tests/test_set_keys.ps1',
  'publish-pipeline/_wsroot_/工具脚本/opencode-package/tests/verify_setup_company_switch.ps1',
  'publish-pipeline/_wsroot_/工具脚本/opencode-portable-upgrade/opencode-portable-upgrade.ps1',
  'publish-pipeline/_wsroot_/工具脚本/probe_btn_contrast_0915.js',
  'publish-pipeline/_wsroot_/工具脚本/probe_cards_geometry.js',
  'publish-pipeline/_wsroot_/工具脚本/probe_draft_ctrl_0914.js',
  'publish-pipeline/_wsroot_/工具脚本/rename_screenshots.py',
  'publish-pipeline/_wsroot_/工具脚本/repro_auth_window3.js',
  'publish-pipeline/_wsroot_/工具脚本/split_ld_semantic_table.py',
  'publish-pipeline/_wsroot_/工具脚本/start_capture_0915.bat',
  'publish-pipeline/_wsroot_/工具脚本/update_example_b_wx_0914.js',
  'publish-pipeline/_wsroot_/工具脚本/verify_wording_fix_0915.py',
  'publish-pipeline/_wsroot_/工具脚本/weixin_auth_watch.js',
  'publish-pipeline/_wsroot_/工具脚本/wx_delete_drafts.js',
]);

/** 扫描一棵树，返回 { hard, soft, exempted, legacy }（rel 一律 posix 斜杠） */
function scanTree(root) {
  const hard = [], soft = [], exempted = [], legacy = [];

  const walk = (absDir, relDir) => {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const rel = relDir ? relDir + '/' + e.name : e.name;
      const abs = path.join(absDir, e.name);
      if (e.isDirectory()) {
        if (EXCLUDE_DIR_RE.some((r) => r.test(rel) || r.test(rel + '/'))) continue;
        walk(abs, rel);
        continue;
      }
      if (!e.isFile()) continue;
      if (!CODE_EXTS.has(path.extname(e.name).toLowerCase())) continue;
      if (EXCLUDE_FILE_RE.some((r) => r.test(rel))) continue;
      if (EXCLUDE_DIR_RE.some((r) => r.test(rel))) continue;

      let text;
      try { text = fs.readFileSync(abs, 'utf8'); } catch (_) { continue; }
      if (!HIT_RE.test(normalizedForHit(text))) continue;

      // 逐行判：注释行与 JSON 说明键跳过
      const lines = text.split(/\r?\n/);
      const hits = [];
      for (let i = 0; i < lines.length; i++) {
        if (!HIT_RE.test(normalizedForHit(lines[i]))) continue;
        if (isCommentLine(lines[i])) continue;
        if (JSON_NOTE_RE.test(lines[i])) continue;
        hits.push({ line: i + 1, text: lines[i].trim() });
      }
      if (!hits.length) continue;

      const rec = { rel, hits };
      if (WHITELIST[rel]) { rec.reason = WHITELIST[rel]; exempted.push(rec); }
      else if (LEGACY_ONEOFF.has(rel)) { rec.reason = LEGACY_ONEOFF_REASON; legacy.push(rec); }
      else if (HARD_RE.some((r) => r.test(rel))) hard.push(rec);
      else soft.push(rec);
    }
  };

  walk(root, '');
  return { hard, soft, exempted, legacy };
}

/** 仓外 OS 登记：Windows 计划任务里把工作空间绝对路径写死在**工作空间之外**，仓内门禁扫不到 */
function checkOsRegistrations() {
  const out = { tasks: [], missing: [] };
  let csv = '';
  // schtasks writes the console codepage (CP936 on this box) even though /xml declares
  // encoding="UTF-16" and emits no UTF-16 bytes. Read it as utf8 and every non-ASCII segment
  // (工具脚本, any Chinese task name) becomes U+FFFD -> fs.existsSync false -> the gate cries about a
  // missing file for a task that runs fine (0929 实踩). chcp 65001 first makes the output real UTF-8.
  const SHELL = 'cmd /c "chcp 65001>nul && ';
  try {
    csv = execSync(SHELL + 'schtasks /query /fo CSV /nh"', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024 });
  } catch (_) { return out; }
  for (const line of csv.split(/\r?\n/)) {
    // 1110：前缀只认 WorkBuddy 会漏掉已改名的 PublishCenter-*（1103 cutover 后 5 条已在新名下，
    // 一直没被这条断言覆盖）。两个前缀都算「我们的通道任务」。
    if (!/(workbuddy|publishcenter)/i.test(line)) continue;
    // CSV: "任务名","下次运行","状态"  … 任务名里带 \WorkBuddy-* 或 \PublishCenter-* 的就是我们的
    const m = /^"([^"]*(?:WorkBuddy|PublishCenter)[^"]*)"/i.exec(line);
    // one registration can come back on several CSV rows -- count each once
    if (m && !out.tasks.some(x => x.toLowerCase() === m[1].toLowerCase())) out.tasks.push(m[1]);
  }
  for (const t of out.tasks) {
    let xml = '';
    try { xml = execSync(SHELL + `schtasks /query /tn "${t}" /xml"`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }); } catch (_) { continue; }
    for (const mm of xml.matchAll(/<Command>([^<]*)<\/Command>|<Arguments>([^<]*)<\/Arguments>/g)) {
      const s = (mm[1] || mm[2] || '');
      for (const pm of s.matchAll(/([A-Za-z]:\\[^"<>]*?\.(?:ps1|bat|cmd|exe|json|js)(?![A-Za-z0-9]))/g)) {
        const p = pm[1].replace(/\\\\/g, '\\');
        if (/(workbuddy|publishcenter)/i.test(p) && !fs.existsSync(p)) out.missing.push({ task: t, path: p });
      }
    }
  }
  return out;
}

function report({ hard, soft, exempted, legacy }, verbose) {
  const ok = (n, d) => console.log('  [OK]   ' + n + (d ? ' —— ' + d : ''));
  const bad = (n, d) => console.log('  [NG]   ' + n + (d ? ' —— ' + d : ''));
  const warn = (n, d) => console.log('  [WARN] ' + n + (d ? ' —— ' + d : ''));

  if (exempted.length) {
    console.log('\n— 已知豁免（有理由的，逐条列出，不是静默放过）—');
    for (const e of exempted) {
      console.log(`  · ${e.rel}（${e.hits.length} 处）`);
      console.log(`      理由: ${e.reason}`);
    }
  }

  if (legacy.length) {
    console.log(`\n— 历史一次性脚本（不判负；清单写死在 LEGACY_ONEOFF，新增文件不会自动进这里）共 ${legacy.length} 个 —`);
    for (const e of legacy) console.log(`  · ${e.rel}（${e.hits.length} 处）`);
    console.log(`      理由: ${LEGACY_ONEOFF_REASON}`);
  }

  if (hard.length) {
    for (const r of hard) {
      bad(`硬命中 ${r.rel}`, `${r.hits.length} 处`);
      for (const h of r.hits) console.log(`         :${h.line}  ${verbose ? h.text : h.text.slice(0, 120)}`);
    }
  } else {
    ok('发布链路 0 处硬编码工作空间绝对路径');
  }

  if (soft.length) {
    warn('非发布链路命中（只提示、不判负）', `${soft.length} 个文件，前 5 个：` + soft.slice(0, 5).map((r) => r.rel).join(' / '));
  }
}

function selftest() {
  // 1214：夹具改落 os.tmpdir，避开工作空间 临时文件/（可能与并行快照任务抢目录）
  const base = path.join(os.tmpdir(), 'check_hardcoded_root_selftest_' + process.pid);
  fs.rmSync(base, { recursive: true, force: true });
  const mk = (rel, content) => {
    const p = path.join(base, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  };

  let pass = 0, fail = 0;
  const check = (desc, got, want) => {
    if (got === want) { pass++; console.log(`  ✅ ${desc}`); }
    else { fail++; console.log(`  ❌ ${desc}（期望 ${want} 实得 ${got}）`); }
  };

  // ⚠ 夹具里不能出现字面量的绝对路径——否则本文件会被自己的门禁命中（第一版就是这样，25 条里 7 条是它自己）。
  //   拆开拼是为了让「被扫的字符串」与「门禁的判据」在源码层面不同形，这是自扫类门禁的常规做法。
  const ABS = 'D:/' + 'Workbuddy' + 'WorkSpace';

  console.log('正例：干净树必须绿');
  mk('publish-pipeline/lib/clean.js', "const p = require('./wsroot').ws('临时文件');\n");
  mk('publish-pipeline/scripts/pack.py', "ZIP_NAME = 'WorkbuddyWorkSpace-V1.zip'   # 文件名约定，不是路径\n");
  check('干净树 → 硬 0', scanTree(base).hard.length, 0);

  console.log('反例 1：往发布链路塞一条真实绝对路径必须红');
  mk('publish-pipeline/lib/dirty.js', `const ROOT = '${ABS}';\n`);
  check('硬命中 → 硬 1', scanTree(base).hard.length, 1);
  fs.rmSync(path.join(base, 'publish-pipeline/lib/dirty.js'));

  console.log('反例 1b：JS 源码里的转义反斜杠（盘符+双反斜杠+工作空间名形态）也必须红');
  const ABS_ESC = ABS.replace(/\//g, '\\\\');
  mk('publish-pipeline/lib/escaped.js', `const ROOT = '${ABS_ESC}';\n`);
  check('转义反斜杠 → 硬 1', scanTree(base).hard.length, 1);
  fs.rmSync(path.join(base, 'publish-pipeline/lib/escaped.js'));

  console.log('反例 2：注释行里的路径**不许**红（否则门禁太笨，会把人逼去删取证注释）');
  mk('publish-pipeline/lib/commented.js', `// 0920：原来这里写死 ${ABS}/临时文件\nconst a = 1;\n`);
  check('注释行 → 硬 0', scanTree(base).hard.length, 0);
  fs.rmSync(path.join(base, 'publish-pipeline/lib/commented.js'));

  console.log('反例 3：JSON 的 _xxxNote 说明键里的路径**不许**红');
  mk('publish-pipeline/cfg.json', `{\n  "_pathsNote": "原来写死 ${ABS}/chrome.exe",\n  "a": 1\n}\n`);
  check('JSON 说明键 → 硬 0', scanTree(base).hard.length, 0);
  fs.rmSync(path.join(base, 'publish-pipeline/cfg.json'));

  console.log('反例 4：非发布链路（工具脚本/）命中只算软，**不许**判负');
  mk('工具脚本/probe_x.js', `const R = '${ABS}';\n`);
  const s = scanTree(base);
  check('工具脚本命中 → 硬 0', s.hard.length, 0);
  check('工具脚本命中 → 软 1', s.soft.length, 1);

  console.log('反例 5：豁免文件里的命中要进「已知豁免」且带理由');
  mk('publish-pipeline/scripts/apply_update_package.py', `DEV_WS = "${ABS}"\n`);
  const s2 = scanTree(base);
  check('豁免文件 → 硬 0', s2.hard.length, 0);
  check('豁免文件 → 豁免 1 且有理由', s2.exempted.length === 1 && !!s2.exempted[0].reason, true);

  console.log('反例 6：运行状态（profiles/input/out）与归档目录不许被扫');
  mk('publish-pipeline/profiles/x/c.js', `const R = '${ABS}';\n`);
  mk('_archive/old/d.js', `const R = '${ABS}';\n`);
  const s3 = scanTree(base);
  check('运行状态与归档 → 硬 0 软 1', s3.hard.length === 0 && s3.soft.length === 1, true);

  fs.rmSync(base, { recursive: true, force: true });
  console.log(`\n自测：${pass}/${pass + fail} ${fail ? '❌ 有失败' : '✅ 全过'}`);
  process.exit(fail ? 1 : 0);
}

function main() {
  const verbose = process.argv.includes('--verbose');
  if (process.argv.includes('--selftest')) return selftest();

  const root = path.resolve(__dirname, '..', '..');
  console.log('工作空间可搬迁性门禁  ' + new Date().toLocaleString('zh-CN'));
  console.log('根: ' + root);

  console.log('\n== 1. 仓内硬编码工作空间绝对路径 ==');
  const res = scanTree(root);
  report(res, verbose);
  // 0922：把「清单里列了、树上却没有」的条目报出来。为什么必须机器判而不是靠注释提醒：
  //   退役一个文件时（0922 就有 4 个移进 _archive/）条目会变成**纸面豁免**——不报错、看不见，
  //   哪天有人把文件还原回来，它就成了静默放过。这正是 AGENTS.md「规则必须可机器校验」那条。
  const staleLegacy = [...LEGACY_ONEOFF].filter((f) => !fs.existsSync(path.join(root, f)));
  if (staleLegacy.length) {
    console.log(`  [WARN] 历史一次性清单有 ${staleLegacy.length} 条指向不存在的文件（纸面豁免，请从 LEGACY_ONEOFF 删掉）：` + staleLegacy.join(' / '));
  }

  console.log('\n== 2. 仓外 OS 登记（Windows 计划任务）==');
  const osr = checkOsRegistrations();
  if (!osr.tasks.length) {
    console.log('  [OK]   本机没有 \\WorkBuddy-* / \\PublishCenter-* 计划任务登记（无需校验；M5 会补上注册与这条断言）');
  } else if (!osr.missing.length) {
    console.log(`  [OK]   ${osr.tasks.length} 条登记的动作路径都存在：` + osr.tasks.join(' / '));
  } else {
    for (const m of osr.missing) console.log(`  [NG]   任务 ${m.task} 的动作路径不存在：${m.path}`);
  }

  const red = res.hard.length + osr.missing.length;
  console.log(`\n结果：硬 ${res.hard.length} / 历史一次性 ${res.legacy.length} / 已知豁免 ${res.exempted.length} / 软 ${res.soft.length}` +
    (osr.missing.length ? ` / OS 侧登记缺路径 ${osr.missing.length}` : ''));
  process.exit(red ? 1 : 0);
}

module.exports = { scanTree, HIT_RE, WHITELIST, EXCLUDE_DIR_RE };
if (require.main === module) main();
