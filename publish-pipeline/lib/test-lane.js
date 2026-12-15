'use strict';
// test-lane.js —— `publish-pipeline/scripts/` 里 test-* 脚本的「谁跑、谁不跑、为什么不跑」唯一正本（1105）。
//
// 为什么要有：这些测试此前只有两条路进 selfcheck——要么被某个 selfcheck 小节逐条点名，
//   要么靠 `check_doc_refs.js` 的孤儿断言在满 7 天后报红。两条路都漏：1029 的
//   `test-sanitize-html.js`（守着手动入库 HTML 清洗器的唯一回归）与 `gen_image_labels.js`
//   就是等满 7 天才被发现的；而 `test_md2batch_yidian.py` 自 1023 起一直红着没人知道
//   （社交尾段自动补 vs 一点号 50 字上限的真冲突），因为它从没被任何门禁跑过。
//   本模块把「未点名的 test 脚本」收进三个桶，缺一个就判负，而不是等 7 天后靠孤儿门撞见。
//
// 三条桶（每个 test 脚本必须恰好落在一条，否则 coverage 报 gap）：
//   auto   —— 离线、夹具隔离、确定性的，由 selfcheck「1ap」每次自动跑（失败即红）。
//   manual —— 需要真浏览器／线上副作用／9876 在跑／长跑，只人工跑；**必须写 why**。
//   helper —— 被别的测试 require 的夹具模块本身不单独跑；**必须写 usedBy 且逐个文件核对**。
// 另外两类不用登记：被 selfcheck.js 直接点名的（自动认）、被聚合器点名的（check_first/second_round_safety.js，
//   二者自身必须仍被 selfcheck 调用，否则名单失效＝本模块判负）。
//
// 加新 test 脚本时只有一件事要做：在下面 MANIFEST 里选一条桶写一行。跑 `--selftest` 可验证本模块能红。
// 用法：
//   node publish-pipeline/lib/test-lane.js            # 分类报告（不跑）
//   node publish-pipeline/lib/test-lane.js --run      # 分类报告 + 跑 auto 桶（全量）
//   node publish-pipeline/lib/test-lane.js --run --staged          # 只跑暂存改动影响到的测试（钩子用）
//   node publish-pipeline/lib/test-lane.js --run --changed a b c   # 指定改动文件，按映射选测
//   node publish-pipeline/lib/test-lane.js --run --staged --plan   # 只打印选中/跳过与理由，不真跑
//   node publish-pipeline/lib/test-lane.js --selftest # 自测（临时夹具，不碰真目录）
// 退出码：0=通过 / 1=auto 测试失败或分类有 gap / 2=采集失效或自测失败

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const impact = require('./test-impact');

const MANIFEST = {
  auto: [
    'test-image-match.js',        // 配图匹配器（banned/零交集/跨业态），纯数据断言
    'test-image-policy.js',       // 审核状态/媒体隔离/段落顺序/视觉去重/容量与预览，临时夹具
    'test-image-outcomes.js',     // 图片级结果台账、谨慎归因与待复核写盘，临时夹具
    'test-recycle.js',            // shouldRecycle 纯函数 + 源码接线断言
    'test-sanitize-html.js',      // 手动入库 HTML 清洗器（1029 A6 的 XSS 回归）
    'test-sq-model-failover.js',  // 顺企免费池 failover 各分支（造假日志+假状态）
    'test-sq-publish-worker.js',  // 清道夫 collectPending 分支夹具
    'test-shunqi-quota-defer.js',  // 1112 额度延后：文案判据/开关面/次日回待发面（纯夹具）
    'test-shunqi-callback.js',    // 1130 顺企回执判读：成功回执被判拒稿的事故钉子（纯数据断言）
    'test-shunqi-title-dup.js',   // 1207 顺企标题重复判因：内联提示（不走 toast）＋早退顺序断言
    'test_join_backend_ids.py',   // join_backend_ids 正反自测（临时文件）
    'test_tidy_busy_gate.py',     // 瘦身 A 段安全闸与让路粒度（~4s）
    'test_apply_local_edits.py',  // apply 侧「本机未提交改动」四路判据（1109；临时 git 夹具，不碰真目录）
    'test_md2batch_yidian.py',    // 一点号官方硬规则 + 尾段短版/promo_body 的端到端（1105 修冲突后移入）
    'test-inbox-wait.js',        // 8443 长轮询：inbox-wait 纯函数 + 真货架回环端到端（1106 代收原主未提交批时同批入库）
    'test-resolve-mcp.js',       // MCP 解析器正反夹具（1111：裸 npx/绝对 npx.cmd 必红、外科式写入保注释），纯临时夹具
    'test-remote-instances.js',  // 1112 外部机＝OpenChamber 远程实例：策略 fail-closed、抑制判据、relay 探活回环，纯临时夹具
    'test_md2batch_encoding.py', // 1112 稿件编码完整性门（U+FFFD／非法 UTF-8）：纯函数＋build/--redline/--encoding-only 三入口临时夹具
    'test-media-freshness.js',   // 1112 媒体新鲜度判据（绿/红/fail-closed 三分支＋「永远判绿」的变异证伪），纯夹具
    'test_clean_base.py',        // 1112 make_full_package --clean-base：脏树从 HEAD 打包/未跟踪不入包，临时 git 仓
    'test_weak_tags_1113.py',    // 1113 弱关联图防线（示例企业A B-217 事故夹具，泛词＋业态桶），纯数据断言
    'test-backend-batch-alias.js', // 1126 载荷目录别名＋证据补全（企业全名/简名目录不匹配），纯临时目录夹具
    'test_products_layout.py',    // 1130 产物库落位：门禁红/黄分级＋归档器下沉漏月份夹层（曾只拦「扔第一层」，最高发的错法不判负）
    'test-auth-selfheal.js',      // 1201 补登记（1130 写的，一直没进桶）：判未授权先自愈的两级阶梯与四条护栏，本地假 HTTP 扮演授权中心，不启 9876/不开浏览器
    'test_md2batch_outname.py',   // 1201 补登记：md2batch 产物文件名生成的正反用例，纯离线
    'test-douyin-guards.js',     // 1214 抖音发布前硬线：正文 4000 字/图 10 张边界与图数截断（纯离线，不开浏览器不真发）
    'test-ld-create-target.js',  // 1202 示例企业D停发日目标日解析：停发顺延/已备/只停创作/别家停发/窗口全停/台账坏/非法日期，纯离线
    'test-daily-runner.js',       // 1202 Phase 1：daily_runner/daily_run_watchdog 的能红能绿夹具（纯临时夹具，不碰生产账本）
    'test-docscan.js',            // 1202 按日期找稿分层扫描：第一层/企业-月份/批次/ _运营，防归档后静默少扫
    'test-auth-service.js',       // 1202 机器侧授权服务+9876三态适配：接口/SSE/锁争用/回退/错误处理，纯离线夹具
    'test_content_ledger.py',     // 1202 md2batch 轻量内容账：content_id/字段/幂等替换/发布字段保留
    'test-daily-shift-lock.js',   // 1207 每日班单跑锁：并发双启/崩溃回收/租约过期/跨企业并发/坏锁（纯临时目录夹具）
    'test-stale-instance-reaper.js', // 1207 陈旧 Chrome 实例回收：三档判据/宽限期归属/顺企现场判定/只报告分支（纯函数）
    'test-fetch-remote-files.js',  // 1207 一条命令取回：正常/SHA不符/门禁失败/干跑/--commit只提交清单内文件（纯临时夹具）
    'test-git-closeout.js',        // 1207 一条命令收口：多组各一笔/无改动/门禁失败还原/干跑/--no-push/信息推导/钩子失败/--from-status（纯临时 git 仓）
    'test_version_scheme.py',      // 1208 版本号改版：两代混排排序/全局序号不跨天清零/失败回退不跳号/同号复打拒绝（纯夹具）
    'test_example_b_publish_flow.js',  // 1209 示例企业B发布半段一条命令：调用顺序/导入失败不建单/mapping 篇数不符不建单（临时假脚本）
    'test-pc-maintenance.js',       // 1210 维护工具四子命令：safe/review/keep 判定、junction 不跟随、md5 重复件、_trash 搬除与回搬、越界拒绝（纯临时夹具，不碰真工作空间）
    'test-check-links.js',          // 1210 链接巡检：本地假站跑栏目分页/详情页内链/404/5xx/超时四分支、并发与限速实测上限、映射表解析与退码分流（不打真站）
    'test-monthly-summary.js',      // 1210 月度汇总：planned=null 不当 0、待补逐日累加、未到日不进分母、链接数只数表格列且跨文档去重、客户名歧义必报错（注入假底账）
    'test-publish-ledger.js',       // 1211 统一发布账本：六家 executor/channel 归一化、事件数、官网/媒体/社交取数、字段齐全、JSONL 回读（纯夹具）
    'test-publish-task.js',         // 1211 Phase 2 统一任务入口：task JSON 校验、site/media dry-run 与 apply、结果解析/退码/事件 JSONL（假底层脚本）
    'test-day-dashboard-remote.js', // 1211 看板远程卡片：采集件优先/旧件回落/同机混用/两机缺失，4 组夹具（纯临时目录）
    'test-weixin-progress-url.js',  // 1214 公众号 progress URL 仅保留 appmsgid，不含 token/appmsg_edit（纯离线）
    'test-platform-rules.mjs',    // 1214 补登记：platform-rules 红绿自证（依赖 hub/worker/dist，缺构建先给提示）
    'test-platform-contract.mjs', // 1214 补登记：15 个旧适配器统一 publish/probe 契约（纯 require 冒烟）
    'test-cover-rotation.mjs',    // 1214 补登记：封面池轮转接进 runner＋池内 sha/视觉可分
    'test-publish-preflight.mjs', // 1214 补登记：发布预检硬线消费共享正本＋edit lane/换封面函数在场
  ],
  manual: [
    { name: 'test-douyin.js', why: '真实发布：arm-gate，须 set WB_LIVE_PUBLISH=1 且发完人工到后台删除' },
    { name: 'test-kuaishou.js', why: '真实发布：arm-gate，同上' },
    { name: 'test-weibo.js', why: '真实发布：arm-gate，同上' },
    { name: 'test-weibo-dryrun.js', why: '需真实 Chrome + 平台登录态（只是省掉发布那一步）' },
    { name: 'test-enterprise-ui.js', why: 'playwright 起真 chrome 渲染 9876 页面' },
    { name: 'test-expired-label.js', why: '需 9876 在跑；服务没起时退 0（装通过），不能进自动道' },
    { name: 'test_tidy_guard.py', why: '跑真盘扫描约 58s（面内包与交接位逐一比对），改瘦身 guard() 或清理面之后跑' },
    { name: 'test-poller-launch.ps1', why: 'PS 夹具（auto 桶只跑 node）：poller 启动参数/自循环抽取函数，19/19，纯函数不碰生产；1106 代收原主未提交批时同批入库' },
    { name: 'test-git-uplink-task.ps1', why: 'PS 夹具：每日 git 上行安装器只读复验（10/10，不注册任务），断言 /bundle/<机>/head 是证据源；同上代收' },
    { name: 'test-backup-all.ps1', why: 'PS 夹具：多目标备份入口的双目标成功/USB 不在位/单目标失败仍执行/干跑不写盘/旧单目标兼容（临时假脚本，不碰生产备份）' },
    { name: 'test-instance-exit-guard.js', why: '真 Chrome + 临时 profile 跑三条退出路径（正常退出/exit(0)/中途 throw，各断言端口与 chrome.exe 无残留）；无浏览器则 SKIP 退 0，需真实浏览器，不进每日 auto 桶' },
    { name: 'test-content-revision-gate.mjs', why: '需 HUB_DATABASE_URL＋固定 content_assets/revisions 夹具与 hub/api/dist 构建产物；只读断言，不进 auto' },
  ],
  helper: [
    { name: 'test-enterprise-fixture.js', usedBy: ['test-enterprise-lifecycle.js', 'test-ports.js'] },
    // 1130：夹具清理的容忍式封装（宿主 safe-delete 按单轮删除量拦批删，测试收尾会崩）。
    // 它不是测试本身，被 4 支测试 require；usedBy 由 test-lane 逐个核对正文。
    { name: 'test-cleanup.js', usedBy: ['test-image-match.js', 'test-image-policy.js', 'test-image-outcomes.js', 'test-state-dirty-keys.js', 'test-batch-contract.js'] },
  ],
};

const AGGREGATORS = ['check_first_round_safety.js', 'check_second_round_safety.js'];
const TEST_RE = /^test[-_].*\.(js|mjs|cjs|py|ps1|bat)$/i;   // 1214：扩 mjs/cjs——此前 5 支 .mjs 机器门游离在采集面外
const MIN_DISCOVERED = 40;   // 低于此数＝采集面坏了（今天 ~68），不许按「全都有人认」静默通过

function scriptsDir(wsRoot) { return path.join(wsRoot, 'publish-pipeline', 'scripts'); }

function discover(wsRoot) {
  const dir = scriptsDir(wsRoot);
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return { names: [], error: '读不到 ' + dir }; }
  const names = ents.filter((e) => e.isFile() && TEST_RE.test(e.name)).map((e) => e.name).sort();
  return { names, error: null };
}

function readTextSafe(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; } }

// 分类 + 查漏。manifest 可注入（自测用）；默认 MANIFEST。
function classify(wsRoot, manifest) {
  const man = manifest || MANIFEST;
  const errors = [];
  const gaps = [];
  const stale = [];
  const rows = [];

  const { names, error } = discover(wsRoot);
  if (error) return { rows, gaps, stale, errors: [error] };
  if (names.length < MIN_DISCOVERED) {
    errors.push(`只发现 ${names.length} 个 test 脚本（下限 ${MIN_DISCOVERED}）——采集失效，不许当「全都有人认」通过`);
  }

  const auto = new Set(man.auto || []);
  const manual = new Map((man.manual || []).map((m) => [m.name, m.why]));
  const helper = new Map((man.helper || []).map((h) => [h.name, h.usedBy || []]));
  const seen = new Set();
  for (const n of [...auto, ...manual.keys(), ...helper.keys()]) {
    if (seen.has(n)) errors.push(`分类重复：${n} 同时登记在多个桶`);
    seen.add(n);
    if (!names.includes(n)) stale.push(n);
  }
  for (const [n, why] of manual) if (!why || !String(why).trim()) errors.push(`manual 缺 why：${n}`);
  for (const [n, usedBy] of helper) {
    if (!usedBy.length) { errors.push(`helper 缺 usedBy：${n}`); continue; }
    const dir = scriptsDir(wsRoot);
    for (const u of usedBy) {
      const p = path.join(dir, u);
      if (!fs.existsSync(p)) { errors.push(`helper ${n} 的 usedBy 不存在：${u}`); continue; }
      const txt = readTextSafe(p);
      const bare = n.replace(/\.(js|py|ps1|bat)$/i, '');
      if (!txt.includes(n) && !txt.includes(bare)) errors.push(`helper ${n} 声称被 ${u} require，但该文件正文里没有它`);
    }
  }

  const selfcheckTxt = readTextSafe(path.join(wsRoot, 'runtime', 'selfcheck.js'));
  const liveAgg = AGGREGATORS.filter((a) => selfcheckTxt.includes(a));
  for (const a of AGGREGATORS) {
    if (!liveAgg.includes(a)) errors.push(`聚合器 ${a} 已不被 selfcheck 调用——它点名的测试实际没人跑，名单失效`);
  }
  const aggTxt = new Map(liveAgg.map((a) => [a, readTextSafe(path.join(scriptsDir(wsRoot), a))]));

  for (const name of names) {
    if (selfcheckTxt.includes(name)) { rows.push({ name, bucket: 'selfcheck' }); continue; }
    const via = liveAgg.find((a) => aggTxt.get(a).includes(name));
    if (via) { rows.push({ name, bucket: 'via', via }); continue; }
    if (auto.has(name)) { rows.push({ name, bucket: 'auto' }); continue; }
    if (manual.has(name)) { rows.push({ name, bucket: 'manual', why: manual.get(name) }); continue; }
    if (helper.has(name)) { rows.push({ name, bucket: 'helper' }); continue; }
    gaps.push(name);
  }
  // 映射表新鲜度：测试依赖变了却没重生成 ⇒ 钩子按改动选测会选错（漏检），必须当场判负。
  try {
    const fresh = impact.checkFresh(wsRoot, man);
    if (!fresh.ok) errors.push(fresh.reason);
  } catch (e) { errors.push('映射表校验失败：' + (e && e.message || e)); }
  return { rows, gaps, stale, errors };
}

function runnerFor(wsRoot, name) {
  if (/\.py$/i.test(name)) {
    return { exe: path.join(wsRoot, 'runtime', 'python', 'python.exe'), args: ['-B', '-X', 'utf8'] };
  }
  const own = path.join(wsRoot, 'runtime', 'node', 'node.exe');
  // 自测夹具是临时目录、没有 runtime/，退回当前 node（生产永远走工作空间 runtime，与 selfcheck 同口径）
  return { exe: fs.existsSync(own) ? own : process.execPath, args: [] };
}

// 跑 auto 桶。WB_LIVE_PUBLISH 一律剔除（真实发布脚本不许被环境变量顺手武装）。
function runAuto(wsRoot, opts) {
  const o = opts || {};
  const timeout = o.timeout || 180000;
  // names 显式传入（含空数组＝本次一支都不跑）优先；未传才回退 manifest.auto 全量。
  const names = Array.isArray(o.names) ? o.names : ((o.manifest || MANIFEST).auto || []);
  const env = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
  delete env.WB_LIVE_PUBLISH;
  // `git commit <pathspec>` exports GIT_INDEX_FILE pointing at the outer commit's temporary
  // next-index before running this hook. Fixture repos inherit it and their `git add`/`reset`
  // then rewrite that outer index: on 1207 one such commit dropped 6,600 tracked paths from its
  // tree. Auto tests must never see the caller's repo/index pointers, so strip them here once
  // for the whole bucket instead of trusting every fixture to remember.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR',
    'GIT_NAMESPACE', 'GIT_CONFIG_PARAMETERS']) delete env[key];
  const results = [];
  for (const name of names) {
    const r = runnerFor(wsRoot, name);
    const t0 = Date.now();
    const res = spawnSync(r.exe, [...r.args, path.join(scriptsDir(wsRoot), name)],
      { cwd: wsRoot, encoding: 'utf8', timeout, env });
    const out = ((res.stdout || '') + (res.stderr || '')).trim();
    const tail = out ? out.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ') : '';
    results.push({
      name, ok: res.status === 0, status: res.status, ms: Date.now() - t0,
      tail: res.error && res.error.code === 'ETIMEDOUT' ? `超时 ${timeout}ms` : tail,
    });
  }
  return results;
}

function summarize(rows) {
  const by = {};
  for (const r of rows) by[r.bucket] = (by[r.bucket] || 0) + 1;
  const order = ['selfcheck', 'via', 'auto', 'manual', 'helper'];
  return order.filter((k) => by[k]).map((k) => `${k} ${by[k]}`).join('｜');
}

function selftest() {
  let fail = 0;
  const check = (label, cond, detail) => {
    if (cond) { console.log('  PASS ' + label); return; }
    fail++; console.log('  FAIL ' + label + (detail ? '  → ' + detail : ''));
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-lane-'));
  const mk = (root, files) => {
    const sd = path.join(root, 'publish-pipeline', 'scripts');
    fs.mkdirSync(sd, { recursive: true });
    fs.mkdirSync(path.join(root, 'runtime'), { recursive: true });
    const all = Object.assign({ 'selfcheck.js': '', 'check_first_round_safety.js': '', 'check_second_round_safety.js': '' }, files);
    for (const [n, body] of Object.entries(all)) {
      const p = n === 'selfcheck.js' ? path.join(root, 'runtime', n) : path.join(sd, n);
      fs.writeFileSync(p, body, 'utf8');
    }
    return root;
  };
  try {
    // 夹具 1：ok / bad / 未归类 / helper 四支，manifest 注入
    const root = mk(path.join(tmp, 'a'), {
      'test-ok.js': 'process.exit(0)\n',
      'test-bad.js': 'console.log("boom: 判据失效")\nprocess.exit(1)\n',
      'test-unclassified.js': 'process.exit(0)\n',
      'test-fixture.js': 'module.exports = 1\n',
      'test-user.js': 'require("./test-fixture")\nprocess.exit(0)\n',
      'selfcheck.js': '// 直挂 test-user.js\n',
    });
    const manifest = {
      auto: ['test-ok.js', 'test-bad.js'],
      manual: [{ name: 'test-fixture.js', why: 'x' }],
      helper: [{ name: 'test-fixture.js', usedBy: ['nope.js'] }],  // 故意：重复 + usedBy 不存在
    };
    const c1 = classify(root, manifest);
    check('未归类的 test 脚本必须报 gap', c1.gaps.includes('test-unclassified.js'), JSON.stringify(c1.gaps));
    check('selfcheck 点名的不报 gap', !c1.gaps.includes('test-user.js'), JSON.stringify(c1.gaps));
    check('重复分类判负', c1.errors.some((e) => e.includes('分类重复')), JSON.stringify(c1.errors));
    check('helper 的 usedBy 不存在判负', c1.errors.some((e) => e.includes('usedBy 不存在')), JSON.stringify(c1.errors));

    // 夹具 2：auto 桶真跑——好脚本绿、坏脚本必须红（证明门禁能红）
    const r2 = runAuto(root, { timeout: 20000, manifest: { auto: ['test-ok.js', 'test-bad.js'] } });
    check('好脚本判绿', r2.find((x) => x.name === 'test-ok.js').ok === true);
    const badOne = r2.find((x) => x.name === 'test-bad.js');
    check('坏脚本判红并带出末行', badOne.ok === false && /boom/.test(badOne.tail), JSON.stringify(badOne));
    const rEmpty = runAuto(root, { timeout: 20000, names: [], manifest: { auto: ['test-ok.js'] } });
    check('空选中集一支都不跑（文档改动零跑）', rEmpty.length === 0, JSON.stringify(rEmpty));

    // 夹具 3：采集面为空必须判负（不许静默全绿）
    const empty = path.join(tmp, 'b');
    fs.mkdirSync(path.join(empty, 'publish-pipeline', 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(empty, 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(empty, 'runtime', 'selfcheck.js'), '', 'utf8');
    const c3 = classify(empty, { auto: [], manual: [], helper: [] });
    check('采集面为空判负', c3.errors.some((e) => e.includes('采集失效')), JSON.stringify(c3.errors));

    // 夹具 4：manifest 里的名字在盘上不存在 ⇒ stale
    const c4 = classify(root, { auto: ['test-gone.js'], manual: [], helper: [] });
    check('已删除的登记项报 stale', c4.stale.includes('test-gone.js'), JSON.stringify(c4.stale));

    // 夹具 5：按改动选测（1207）——子集命中、共享面回落全量、文档零跑、未知面全量
    const man5 = {
      auto: ['test-alpha.js', 'test-beta.js'],
      manual: [],
      helper: [{ name: 'test-fixture.js', usedBy: ['test-alpha.js'] }],
    };
    const map5 = {
      entries: [
        { pattern: 'publish-pipeline/scripts/alpha.js', glob: false, source: 'inferred', tests: ['test-alpha.js'], basis: ['x'] },
        { pattern: 'publish-pipeline/auth-service/**', glob: true, source: 'explicit', tests: ['test-beta.js'], basis: ['y'] },
      ],
    };
    const pl = (files) => impact.plan(root, files, man5, map5);
    const s1 = pl(['publish-pipeline/scripts/alpha.js']);
    check('映射命中只跑对应测试', s1.mode === 'subset' && s1.selected.join() === 'test-alpha.js' && s1.skipped.join() === 'test-beta.js', JSON.stringify(s1));
    const s2 = pl(['publish-pipeline/scripts/test-beta.js']);
    check('改动测试自身必跑它', s2.selected.includes('test-beta.js'), JSON.stringify(s2.selected));
    const s3 = pl(['publish-pipeline/scripts/test-fixture.js']);
    check('改 helper 跑 require 它的测试', s3.selected.join() === 'test-alpha.js', JSON.stringify(s3.selected));
    const s4 = pl(['publish-pipeline/lib/wsroot.js']);
    check('共享 lib 回落全量', s4.mode === 'full' && s4.selected.length === 2, JSON.stringify(s4));
    const s5 = pl(['publish-pipeline/scripts/check_doc_refs.js']);
    check('门禁脚本回落全量', s5.mode === 'full', JSON.stringify(s5));
    const s6 = pl(['package.json']);
    check('package.json 回落全量', s6.mode === 'full', JSON.stringify(s6));
    const s7 = pl(['publish-pipeline/scripts/unmapped.js']);
    check('未登记文件回落全量', s7.mode === 'full', JSON.stringify(s7));
    const s8 = pl(['产物库/文档/某企业/2026-12/a.md']);
    check('文档产物改动零跑', s8.mode === 'none' && s8.selected.length === 0, JSON.stringify(s8));
    const s9 = pl([]);
    check('没有改动信息回落全量', s9.mode === 'full', JSON.stringify(s9));
    const s10 = pl(['publish-pipeline/auth-service/test/a.test.js']);
    check('显式 glob 目录映射命中', s10.selected.join() === 'test-beta.js', JSON.stringify(s10.selected));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 清理失败不影响断言 */ }
  }
  console.log(`\n自测：${fail === 0 ? '全部通过' : fail + ' 条失败'}`);
  return fail === 0 ? 0 : 2;
}

// 取暂存区改动（相对仓库根、正斜杠）。rename 用 --no-renames 拆成删+增，避免漏旧路径。
function stagedChanges(wsRoot) {
  const git = process.env.GIT_EXE || 'git';
  const res = spawnSync(git, ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '--no-renames'],
    { cwd: wsRoot, encoding: 'utf8' });
  if (res.status !== 0) {
    return { ok: false, error: (((res.stdout || '') + (res.stderr || '')).trim() || 'git diff --cached 失败') };
  }
  return { ok: true, files: String(res.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean) };
}

// 打印「本次选中谁、跳过多少、为什么」——钩子的透明度就靠这一行。
function printImpact(sel) {
  if (sel.fallback) {
    const where = sel.fallback.file ? `${sel.fallback.file}（${sel.fallback.why}）` : sel.fallback.why;
    console.log(`  [impact] 回落全量：${where}`);
  } else if (sel.mode === 'none') {
    console.log(`  [impact] 选中 0 支／跳过 ${sel.skipped.length} 支（改动均无自动测试依赖）`);
    for (const x of (sel.noImpact || [])) console.log(`    · 无影响 ${x.file} —— ${x.why}`);
    return;
  } else {
    console.log(`  [impact] 选中 ${sel.selected.length} 支／跳过 ${sel.skipped.length} 支（按改动映射）`);
  }
  for (const n of sel.notes || []) console.log(`    + ${n.test} ← ${n.why}`);
  if (sel.skipped && sel.skipped.length) console.log(`    - 跳过 ${sel.skipped.length} 支：${sel.skipped.join(', ')}`);
  for (const x of (sel.noImpact || [])) console.log(`    · 无影响 ${x.file} —— ${x.why}`);
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) process.exit(selftest());
  const wsRoot = path.resolve(__dirname, '..', '..');
  const r = classify(wsRoot);
  console.log('===== test 脚本站位（唯一正本＝publish-pipeline/lib/test-lane.js）=====');
  console.log(`  发现 ${r.rows.length + r.gaps.length} 支：${summarize(r.rows)}${r.gaps.length ? '｜未归类 ' + r.gaps.length : ''}`);
  for (const row of r.rows) {
    if (row.bucket === 'manual' || row.bucket === 'helper') console.log(`  [${row.bucket}] ${row.name} —— ${row.why || ''}`);
  }
  for (const e of r.errors) console.log('  [NG] ' + e);
  for (const n of r.stale) console.log('  [NG] 登记了但盘上不存在：' + n);
  for (const n of r.gaps) console.log('  [NG] 未归类（会等 7 天后被孤儿门撞见）：' + n + ' —— 在 MANIFEST 里选一条桶写一行');
  if (argv.includes('--run')) {
    // 三种输入：--staged（钩子）／--changed <文件…>（手工复验）／都不带（全量，行为不变）。
    let changed = null;
    if (argv.includes('--staged')) {
      const st = stagedChanges(wsRoot);
      if (st.ok) changed = st.files;
      else console.log(`  [impact] 取暂存改动失败（${st.error}）⇒ 回落全量`);
    } else {
      const i = argv.indexOf('--changed');
      if (i > -1) {
        changed = [];
        for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j++) changed.push(argv[j]);
      }
    }
    const sel = impact.plan(wsRoot, changed === null ? [] : changed, MANIFEST);
    printImpact(sel);
    if (argv.includes('--plan')) {
      console.log(`  [impact] --plan：不执行（${sel.mode}，${sel.selected.length}/${MANIFEST.auto.length} 支）`);
    } else {
      const results = runAuto(wsRoot, { names: sel.selected });
      for (const x of results) {
        if (!x.ok) console.log(`  [NG] auto 失败 ${x.name}（${x.ms}ms）：${x.tail}`);
      }
      const failed = results.filter((x) => !x.ok);
      console.log(`  auto 桶本次 ${results.length}/${MANIFEST.auto.length} 支：绿 ${results.length - failed.length}／红 ${failed.length}（${results.reduce((s, x) => s + x.ms, 0)}ms）`);
      if (failed.length) process.exit(1);
    }
  }
  if (r.errors.length || r.stale.length || r.gaps.length) process.exit(1);
  process.exit(0);
}

if (require.main === module) main();
module.exports = { MANIFEST, AGGREGATORS, discover, classify, runAuto, selftest, stagedChanges };
