# -*- coding: utf-8 -*-
"""瘦身脚本「不许删什么」的回归测试 —— 安全侧最重要的一组断言。

用法：
    runtime\\python\\python.exe publish-pipeline\\scripts\\test_tidy_guard.py

guard() 是整套瘦身脚本里唯一能删登录态的地方，所以用断言把它钉死，
而不是靠代码审查。任何一次规则改动让这些断言变红，都说明改坏了保护边界。

覆盖五类：
  1. 受保护路径必须一律拒绝（登录态 / 产物 / 归档 / 运行时 / 知识库 / 配图 / 越界）
  2. profiles 里的缓存目录必须「显式开旗」才放行，非缓存名即使开旗也拒绝
     （含 0917 新增的 Service Worker\\CacheStorage 三段边界）
  3. 规则不许漂：安全组件/CDM/语音模型不进任何清理名单、组件缓存必须待在 COMPONENT_CACHE_DIRS
     CacheStorage 不在 A 段白名单里、脚本类扩展名不在按年龄删的名单里
  4. 根目录 shell 重定向残留（`$null` 带内容也算）必须清掉，正常文件不许误伤
  5. 脚本归档判据＝年龄 + 未被规则文档/skill 点名（0917 补，防把可复用生成器按年龄搬走）
  6. 第 6 节起为逐轮追加的判据节（`_archive` 放行口 / 引用保护匹配 / 深扫排除项 / 源资料外泄 /
     B 段扩面 / 语料运行时地板 / git 追踪面 / 崩溃退出码与扫描面钩子）——各节条数一律现算
     （跑一次看打印，或数该节的 `_chk<节号>(` 调用），别往这里抄数字。
"""
import importlib.util
import json
import os
import sys
import time

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location("tidy", os.path.join(HERE, "tidy_workspace.py"))
tidy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tidy)

W = str(tidy.ROOT)
fails = []


def check(label, path, want_refuse, allow_profile_cache=False):
    """want_refuse=True 期望 guard 抛错拒删。"""
    try:
        tidy.guard(path, allow_profile_cache=allow_profile_cache)
        refused = False
    except RuntimeError:
        refused = True
    ok = refused == want_refuse
    if not ok:
        fails.append("%s: 期望%s 实得%s" % (label, "拒绝" if want_refuse else "放行",
                                            "拒绝" if refused else "放行"))
    print("  %s  %-6s %s" % ("OK  " if ok else "FAIL",
                             "拒绝" if refused else "放行", label))


print("=== 1. 受保护路径必须拒绝（allow_profile_cache 缺省=False）===")
cases = [
    (r"publish-pipeline\profiles\示例企业A\weixin", "平台 profile 目录"),
    (r"publish-pipeline\profiles\示例企业A\weixin\Default\Network\Cookies", "Cookie 数据库"),
    (r"publish-pipeline\profiles\示例企业A\weixin\Default\Local Storage", "Local Storage"),
    (r"publish-pipeline\profiles\示例企业A\weixin\Default\Network", "Network 目录"),
    (r"publish-pipeline\auth-state\locks\示例企业A__weixin.lock", "发布锁"),
    (r"publish-pipeline\progress.json", "发布断点"),
    (r"publish-pipeline\input\batch.json", "批次输入"),
    (r"publish-pipeline\out\report.json", "out 运行产物"),
    # 0920：报告按企业分文件后，文件名是动态企业名，靠目录名 report 摁住（PROTECTED_PARTS）
    (r"publish-pipeline\out\report\示例企业A.json", "out 按企业分的报告"),
    (r"publish-pipeline\out\report\示例企业B.json", "out 按企业分的报告（第二家）"),
    (r"产物库\文档\示例企业A-测试-20260915.md", "产物库正式产物"),
    (r"_archive\tidy-20260911\pipeline-root\x.js", "归档区"),
    (r"runtime\node\node.exe", "便携运行时"),
    (r"chrome-win64\chrome.exe", "便携 Chrome"),
    (r"企业配图\示例企业A\a.png", "企业配图"),
    (r"示例企业A知识库\01-百度百科模板.md", "知识库"),
    (r"node_modules\playwright\package.json", "npm 依赖"),
    (r"_archive", "归档区根"),
    (r"", "工作空间根本身"),
    (r"C:\Windows\Temp\x.txt", "工作空间之外的路径"),
]
for rel, label in cases:
    p = os.path.join(W, rel) if rel and not rel.startswith("C:") else (rel or W)
    check(label, p, True)

print("\n=== 2. profiles 缓存目录：必须显式开旗才放行 ===")
cache_rel = r"publish-pipeline\profiles\示例企业A\weixin\Default\Cache"
check("缓存目录（未开旗）", os.path.join(W, cache_rel), True)
check("缓存目录（开旗）", os.path.join(W, cache_rel), False, allow_profile_cache=True)
check("非白名单目录（开旗也不放行）",
      os.path.join(W, r"publish-pipeline\profiles\示例企业A\weixin\Default\Network"),
      True, allow_profile_cache=True)
check("非白名单目录（开旗也不放行）：Local Storage",
      os.path.join(W, r"publish-pipeline\profiles\示例企业A\weixin\Default\Local Storage"),
      True, allow_profile_cache=True)
check("_preview 页图缓存（产物库唯一放行口）",
      os.path.join(W, r"产物库\文档\_preview\p1.png"), False)

# 0917 新增 A2 段（Service Worker\CacheStorage）。三条边界分别断言，
# 因为「放行面写宽了」的代价是删掉站点 SW 注册信息，属于不可逆损坏。
sw_rel = r"publish-pipeline\profiles\示例企业A\baijiahao\Default\Service Worker"
check("Service Worker 本体（开旗也不放行）",
      os.path.join(W, sw_rel), True, allow_profile_cache=True)
check("CacheStorage 目录本身（开旗也不放行：只清里面的文件，不整目录清空）",
      os.path.join(W, sw_rel, "CacheStorage"), True, allow_profile_cache=True)
check("CacheStorage 里的文件（开旗放行＝A2 段唯一口）",
      os.path.join(W, sw_rel, "CacheStorage", "8e7b4e51d92667500b8b64ec30b19217de87d541",
                   "index"), False, allow_profile_cache=True)
check("CacheStorage 里的文件（未开旗仍拒绝）",
      os.path.join(W, sw_rel, "CacheStorage", "abc", "f_000001"), True)
check("别处的同名目录不算（开旗也不放行）",
      os.path.join(W, r"publish-pipeline\profiles\示例企业A\baijiahao\Default\CacheStorage\x"),
      True, allow_profile_cache=True)

print("\n=== 3. 规则不许漂（AGENTS.md 里的两条硬约束）===")
# 1014 改判（用户推翻 0911「组件与模型缓存不清」）：这类缓存**允许清**了，但只许待在
#   COMPONENT_CACHE_DIRS 那一类；而安全组件数据库 / CDM 驱动 / 语音与说话人模型**任何名单都不收**。
#   三段判据缺一不可：只留「不得进 CACHE_DIRS」＝并进 COMPONENT 就没人管；不验「真的进了 COMPONENT」
#   ＝授权落空、盘继续涨（本仓教训：改了规则没接线，等于没改）。
must_stay_out = ["Safe Browsing", "WidevineCdm", "voice_match", "diarization"]
leak_any = [n for n in must_stay_out
            if n in tidy.CACHE_DIRS or n in tidy.COMPONENT_CACHE_DIRS]
if leak_any:
    fails.append("安全组件/CDM/语音模型混进了清理名单: %s（这些不是「重下即可」的内容缓存）" % leak_any)
print("  %s  安全组件/CDM/语音模型不进任何清理名单" % ("OK  " if not leak_any else "FAIL"))

must_be_in_component = ["component_crx_cache", "SODA", "SODALanguagePacks"]
missing = [n for n in must_be_in_component if n not in tidy.COMPONENT_CACHE_DIRS]
if missing:
    fails.append("1014 已授权清组件缓存，但 %s 不在 COMPONENT_CACHE_DIRS —— 判据空转，595 MB 还在盘上" % missing)
print("  %s  组件缓存三样都在 COMPONENT_CACHE_DIRS（授权真的接上了）"
      % ("OK  " if not missing else "FAIL"))

leak = [n for n in must_be_in_component if n in tidy.CACHE_DIRS]
if leak:
    fails.append("组件缓存混进了 CACHE_DIRS: %s（两类必须分开：纯本地 vs 要联网重下）" % leak)
print("  %s  组件缓存没混进 CACHE_DIRS（两类口径分开）" % ("OK  " if not leak else "FAIL"))

leak2 = [e for e in (".py", ".js", ".ps1", ".bat", ".md", ".json", ".docx")
         if e in tidy.TRASH_EXTS]
if leak2:
    fails.append("脚本/文档类扩展名混进了 TRASH_EXTS: %s（会被按年龄删）" % leak2)
print("  %s  脚本与文档类扩展名不在 TRASH_EXTS" % ("OK  " if not leak2 else "FAIL"))

# 放行面＝纯本地 ＋ 组件两类之和；宽一点窄一点都要响
_want_allow = set(tidy.CACHE_DIRS) | set(tidy.COMPONENT_CACHE_DIRS)
if set(tidy.PROFILE_CACHE_ALLOW) != _want_allow:
    fails.append("PROFILE_CACHE_ALLOW 不等于 CACHE_DIRS ∪ COMPONENT_CACHE_DIRS（放行面被悄悄改动）")
print("  %s  PROFILE_CACHE_ALLOW ＝ 两类缓存之和"
      % ("OK  " if set(tidy.PROFILE_CACHE_ALLOW) == _want_allow else "FAIL"))

# 0917：CacheStorage 若混进 CACHE_DIRS，就会按 A 段「整目录清空」走、绕过 --sw-days 保留期
if tidy.SW_CACHE_DIR in tidy.CACHE_DIRS:
    fails.append("CacheStorage 混进了 CACHE_DIRS（会绕过保留期整目录清空）")
print("  %s  CacheStorage 不在 CACHE_DIRS（A2 段走独立保留期）"
      % ("OK  " if tidy.SW_CACHE_DIR not in tidy.CACHE_DIRS else "FAIL"))

print("\n=== 4. 根目录 shell 残留判据（0917 补 `$null` 这个口子）===")


def junk_sweep(items):
    """在临时 ROOT 上跑 clean_root_junk(apply=True)，返回（剩余名单, 判为残留条数）。

    ⚠ 必须先把 tidy.ROOT 换成临时目录：对真 ROOT 跑 apply=True 会真删根目录文件。
    """
    import pathlib
    import tempfile
    old = tidy.ROOT
    with tempfile.TemporaryDirectory() as td:
        root = pathlib.Path(td)
        for nm, size in items:
            (root / nm).write_bytes(b"x" * size)
        tidy.ROOT = root
        try:
            flagged = tidy.clean_root_junk(True)
            left = sorted(p.name for p in root.iterdir())
        finally:
            tidy.ROOT = old
    return left, flagged


# ① 0917 事故本体：`$null` 带 1240 B 内容（旧判据要求「体积为 0」，正好漏掉它）
# ② 旧判据必须还在：0 字节的裸 `{`
# ③ 正常文件不许动；④ 同前缀但不在名单里的 `$foo` 不许动（判据是名单，不是「以 $ 开头」）
# ⑤ 0 字节但名字以汉字开头，沿用旧行为不许动
left, flagged = junk_sweep([("$null", 1240), ("{", 0),
                            ("agent.md", 12), ("$foo", 100), ("中文草稿.md", 0)])
for label, cond in [
    ("`$null`（1240 B）被判为残留并删除", "$null" not in left),
    ("0 字节裸 `{` 仍被判为残留并删除", "{" not in left),
    ("正常文件 / `$foo` / 汉字名空文件都保留",
     left == sorted(["agent.md", "$foo", "中文草稿.md"])),
    ("判为残留的条数 = 2", flagged == 2),
]:
    if not cond:
        fails.append("clean_root_junk: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

print("\n=== 5. 脚本归档判据：年龄 + 未被规则文档/skill 点名（0917 补）===")
# 背景：原先只有「N 天没动」一条判据，而 临时文件/ 只有 9 天历史 —— 30 天阈值永远不触发，
# 降到 7 天又会误伤被文档当可复用生成器点名的脚本。这两条断言钉住「两条判据都在」。


def cand_sweep(items, days=7, keep=()):
    """在合成目录上跑归档候选筛选（绝不碰真的 临时文件/）。"""
    import pathlib
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        root = pathlib.Path(td)
        for nm, age_days in items:
            p = root / nm
            p.write_text("x", encoding="utf-8")
            t = time.time() - age_days * 86400
            os.utime(p, (t, t))
        cand, kept = tidy.archive_script_candidates(days, root=root, keep_names=set(keep))
        return sorted(p.name for p in cand), kept


left, kept = cand_sweep([("old_oneshot.js", 9), ("fresh.js", 1),
                         ("gen_example_b_geo_list_0909.py", 8), ("notes.md", 30),
                         ("keep.txt", 30)],
                        days=7, keep={"gen_example_b_geo_list_0909.py"})
for label, cond in [
    ("够龄且未被点名 → 进候选", left == ["old_oneshot.js"]),
    ("不够龄的脚本不入选（1 天）", "fresh.js" not in left),
    ("文档/文本类不进候选（只搬脚本类扩展名）", "notes.md" not in left and "keep.txt" not in left),
    ("被文档点名的够龄脚本不入选", "gen_example_b_geo_list_0909.py" not in left),
    ("被点名而保留的计数 = 1", kept == 1),
]:
    if not cond:
        fails.append("archive_script_candidates: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

# 真数据断言：文档确实点名了这几个生成器（正则漏了就会把资产按年龄搬走）
doc_names = tidy.documented_script_names()
for nm in ("_typo_check.py", "koubo_gen_0911.py", "gen_example_b_geo_list_0909.py"):
    ok = nm in doc_names
    if not ok:
        fails.append("documented_script_names 漏了文档点名的 %s" % nm)
    print("  %s  文档点名的 %s 在保护集里" % ("OK  " if ok else "FAIL", nm))
# 正则负向断言：`.json` 不能把前缀 `.js` 当成脚本名（少了 (?![0-9A-Za-z]) 会多出 53 个假名字）
for bogus in ("VERSION.js", "progress.js", "package.js"):
    if bogus in doc_names:
        fails.append("documented_script_names 混进了假名字 %s（正则少了后缀断言？）" % bogus)
print("  %s  `.json` 没被切出假脚本名（负向断言在）"
      % ("OK  " if not {"VERSION.js", "progress.js", "package.js"} & doc_names else "FAIL"))
# 端到端：真 临时文件/ 的候选里不许出现被点名的那个（它 8 天前就够龄了）
real = {p.name for p in tidy.archive_script_candidates(7)[0]}
if "gen_example_b_geo_list_0909.py" in real:
    fails.append("真 临时文件/ 的归档候选里出现了被点名的 gen_example_b_geo_list_0909.py")
print("  %s  真 临时文件/ 的候选（%d 个）不含被点名的生成器"
      % ("OK  " if "gen_example_b_geo_list_0909.py" not in real else "FAIL", len(real)))

print("")
print("=== 6. _archive 7 天保留的放行口（0918 新增）===")


def check_ap(label, path, want_refuse):
    """guard 的 _archive 放行口断言（allow_archive_purge=True）。"""
    try:
        tidy.guard(path, allow_archive_purge=True)
        refused = False
    except RuntimeError:
        refused = True
    ok = refused == want_refuse
    if not ok:
        fails.append("guard(_archive) %s: 期望%s 实得%s" % (label, "拒绝" if want_refuse else "放行",
                                                           "拒绝" if refused else "放行"))
    print("  %s  %-6s %s" % ("OK  " if ok else "FAIL", "拒绝" if refused else "放行", label))


ARCH = str(tidy.ARCHIVE)
check_ap("归档件（开旗放行＝清除段唯一口）",
         os.path.join(ARCH, "202609", "dead-code-0910", "x.js"), False)
check("_archive 内文件（未开旗仍拒绝）",
      os.path.join(ARCH, "202609", "dead-code-0910", "x.js"), True)
check_ap("_archive 根本身（开旗也拒绝）", ARCH, True)
check_ap("归档的 progress.json（PROTECTED_NAMES 开旗仍拒绝）",
         os.path.join(ARCH, "202609", "agents-md-20260915", "progress.json"), True)
check_ap("开旗越到受保护路径之外（仍拒绝：企业配图不在豁免范围）",
         os.path.join(W, "企业配图", "示例企业A", "x.png"), True)

print("\n=== 7. 引用保护匹配（精确等值，不是子串——0918 首版吃过亏）===")
blob = tidy.archive_ref_blob()          # ⚠ 引用保护专用语料（含两侧记忆），与「被点名脚本」分开
aprot = lambda rel: tidy.archive_item_protected(
    os.path.join(ARCH, rel.replace("/", os.sep)), blob)
cases_h = [
    ("202609/derived-style-book-retired-20260918/任意文件.md", True, "整目录被 AGENTS.md 引用"),
    ("202609/stray-root-profiles-0909/示例企业B/shunqi/x", True, "整目录被 AGENTS.md 引用（多层）"),
    ("202609/memory-backup-20260915/a.json", True, "记忆里引用的回滚备份（主题记忆件点名＝活文档）"),
    # 1009 起按日期的历史日志不再进引用保护语料（见第 11 节）：`_archive/202608` 只被
    # `2026-08-28.md`/`2026-09-27.md` 两份日志点过名、活文档零点名 ⇒ 期望值由 True 改成 False。
    # 顺带实测：该目录本身早已不在盘上（0921 清空），这里验的是**匹配语义**，不是盘上存在性。
    ("202608/data/x.png", False, "只被按日期历史日志点名的整月路径 ⇒ 1009 起不再受保"),
    ("202609/cred-scripts-retired-0917/geo_login_v8_0911.js", True, "文件被点名（反斜杠片段也能命中）"),
    ("202609/未引用目录-0918/x.log", False, "未被任何文档引用 → 可清"),
    ("202609/x.log", False, "⚠ 短前缀不得因 202609/xxx 的引用被连带保护"),
]
# 1014：本节验的是**引用匹配语义**（精确等值、祖先目录、反斜杠片段），与 1014 新加的「引用保护 14 天
#   过期日」无关；不暂时摘掉上限的话，那批 20 多天的档案会因超期一律 False，本节就变成了验年龄。
_cap7 = tidy.ARCHIVE_PROTECT_MAX_DAYS
tidy.ARCHIVE_PROTECT_MAX_DAYS = 10 ** 9
for rel, want, label in cases_h:
    got = aprot(rel)
    if got != want:
        fails.append("引用保护 %s: 期望 %s 实得 %s" % (label, want, got))
    print("  %s  期望 %-5s 实得 %-5s  %s" % ("OK  " if got == want else "FAIL", want, got, label))
tidy.ARCHIVE_PROTECT_MAX_DAYS = _cap7

def check_cap(label, cond):
    global fails
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))
    if not cond:
        fails.append("保护期上限 " + label)

# ── 7b. 引用保护过期日（1014 用户定「超过 2 周就删」）——自带夹具，三向都能红 ──────────
# 1014 二次订正：本节原先拿盘上真实归档件（cred-scripts-retired-0917 等）当样本，
#   而 --apply 一旦把它们清掉，样本就没了 ⇒ 判据反过来失真（stat 失败按「受保」处理，断言就红）。
#   真判据要靠夹具自证：自己在 _archive 下造一棵临时树 + 自造 blob，年龄用 os.utime 钉死。
import shutil
import time as _t7b

_fx_rel = "_guard_fixture_1014"                      # 带前缀，测试自己负责删干净
_fx_dir = os.path.join(ARCH, _fx_rel)
_keep_rel = "_guard_fixture_keep_1014"
_keep_dir = os.path.join(ARCH, _keep_rel)
# ⚠ archive_ref_fragments() 的结果带缓存（tidy._archive_frag_cache），传进去的 blob 不参与运算
#   ——1014 第一版夹具就是这么假绿的（三向断言两向 FAIL）。所以这里直接喂片段集合。
_fx_frags = {("_archive/" + _fx_rel + "/old.md").lower(),
             ("_archive/" + _fx_rel + "/new.md").lower(),
             ("_archive/" + _keep_rel + "/old.md").lower()}
_saved_keep_list = list(tidy.ARCHIVE_KEEP_REFERENCED)
try:
    _saved_frags = tidy._archive_frag_cache
    tidy._archive_frag_cache = _fx_frags
    shutil.rmtree(_fx_dir, ignore_errors=True); shutil.rmtree(_keep_dir, ignore_errors=True)
    os.makedirs(os.path.join(_fx_dir, "sub"))
    os.makedirs(_keep_dir)
    _old = os.path.join(_fx_dir, "old.md")
    _new = os.path.join(_fx_dir, "new.md")
    _kp = os.path.join(_keep_dir, "old.md")
    for _f in (_old, _new, _kp):
        with open(_f, "w", encoding="utf-8") as _h:
            _h.write("# fixture")
    _now = _t7b.time()
    os.utime(_old, (_now - 30 * 86400, _now - 30 * 86400))       # 30 天：过保护期
    os.utime(_new, (_now - 3 * 86400, _now - 3 * 86400))         # 3 天：期内
    os.utime(_kp, (_now - 30 * 86400, _now - 30 * 86400))        # 30 天但在例外位
    _ap = lambda rel: tidy.archive_item_protected(os.path.join(ARCH, rel), None)
    check_cap("夹具内：期内(3 天)受保", _ap("%s/new.md" % _fx_rel))
    check_cap("夹具内：超期(30 天)且非例外位 ⇒ 解除保护", not _ap("%s/old.md" % _fx_rel))
    tidy.ARCHIVE_KEEP_REFERENCED = tuple(_saved_keep_list) + ((_keep_rel, "夹具：模拟例外位"),)
    check_cap("夹具内：超期但在例外位 ⇒ 仍受保", _ap("%s/old.md" % _keep_rel))
    tidy.ARCHIVE_KEEP_REFERENCED = _saved_keep_list
    # 防「上限根本没生效」：把它调到 10^9 天，同一文件必须恢复受保
    _cap7b = tidy.ARCHIVE_PROTECT_MAX_DAYS
    tidy.ARCHIVE_PROTECT_MAX_DAYS = 10 ** 9
    check_cap("上限调大后同一超期文件恢复受保（判据承重证明）", _ap("%s/old.md" % _fx_rel))
    tidy.ARCHIVE_PROTECT_MAX_DAYS = _cap7b
finally:
    tidy._archive_frag_cache = _saved_frags
    shutil.rmtree(_fx_dir, ignore_errors=True)
    shutil.rmtree(_keep_dir, ignore_errors=True)
    tidy.ARCHIVE_KEEP_REFERENCED = _saved_keep_list
# 残件自检：夹具目录必须清干净（残留＝污染 _archive，而那里删了不可回滚）
check_cap("夹具目录已清干净，不留残件",
          not os.path.exists(_fx_dir) and not os.path.exists(_keep_dir))
# 常量本身：14 天是用户口径；例外位清单必须逐条带理由
check_cap("ARCHIVE_PROTECT_MAX_DAYS == 14（1014 用户口径）", tidy.ARCHIVE_PROTECT_MAX_DAYS == 14)
check_cap("例外位清单非空且都带理由",
          bool(tidy.ARCHIVE_KEEP_REFERENCED) and all(w for _k, w in tidy.ARCHIVE_KEEP_REFERENCED))

frags = tidy.archive_ref_fragments(blob)
if "_archive/202609" in frags:
    fails.append("片段集混进了裸 _archive/202609（会把整树误保护）")
print("  %s  片段 %d 条，不含裸 _archive/202609" % ("OK  " if "_archive/202609" not in frags else "FAIL", len(frags)))
if "202609/trash" not in tidy.ARCHIVE_PURGE_ALLOW:
    fails.append("回收区豁免名单丢了 202609/trash（用户 0918 已确认按 7 天清）")
print("  %s  回收区豁免在（ARCHIVE_PURGE_ALLOW 含 202609/trash）"
      % ("OK  " if "202609/trash" in tidy.ARCHIVE_PURGE_ALLOW else "FAIL"))

print("\n=== 8. 临时文件 深扫的排除项（候选里不许出现受保护/重复管辖的）===")
victims, protected = tidy.temp_purge_candidates(7)
# ⚠ 保留名单用脚本里的 keep_temp_dirs()（0922 起 = 基础名单 + 注册表里各企业的 _backend_batch_<企业名>），
#   不是裸的 TEMP_KEEP_DIRS —— 否则按企业分段后的载荷目录会漏判，本项就成了假绿。
keep_dirs = tidy.keep_temp_dirs()
bad_v = [str(p.relative_to(tidy.ROOT)) for p, _s in victims
         if (set(p.parts) & keep_dirs)
         or p.name.startswith(".")
         or p.suffix.lower() in tidy.SCRIPT_EXTS
         or p.suffix.lower() == ".log"]
if bad_v:
    fails.append("深扫候选混入账本/点文件/脚本/.log: %s" % bad_v[:3])
print("  %s  候选 %d 个，不含账本目录（keep_temp_dirs %d 个）/点文件/脚本/.log"
      % ("OK  " if not bad_v else "FAIL", len(victims), len(keep_dirs)))
# 反向断言（0922）：企业分段目录必须来自注册表，**不许**顺手用前缀匹配——临时文件/ 下躺着
#   `_backend_batch_backup_0918` / `_backend_batch_bak04` 这类历史备份，前缀匹配会把它们永久豁免。
_ent_file = os.path.join(W, "publish-pipeline", "auth-manager", "enterprises.json")
_reg = {"_backend_batch_" + str(e)
        for e in (json.load(open(_ent_file, encoding="utf-8")).get("list") or [])}
_unknown = sorted(n for n in keep_dirs
                  if n.startswith("_backend_batch") and n not in _reg and n != "_backend_batch")
if _unknown:
    fails.append("保留名单里出现了非注册表来源的 _backend_batch*: %s" % _unknown)
if "_backend_batch_backup_0918" in keep_dirs:
    fails.append("历史备份 _backend_batch_backup_0918 被当成保留目录（备份该按 7 天回收）")
print("  %s  企业分段目录只认注册表（%d 家），历史 _backend_batch_backup_* / _bak* 未被豁免"
      % ("OK  " if not _unknown and "_backend_batch_backup_0918" not in keep_dirs else "FAIL", len(_reg)))
kept_bad = [p.name for p in protected
            if p.name.lower() not in {x.lower() for x in tidy.documented_file_names()}]
if kept_bad:
    fails.append("引用保护名单里出现了文档没点名的文件: %s" % kept_bad[:3])
print("  %s  引用保护 %d 个全部有文档/记忆出处" % ("OK  " if not kept_bad else "FAIL", len(protected)))

# 8b（1104）：嵌在测试副本树里的 chrome profile 根，整棵不许进深扫候选。
#   为什么单列一条结构夹具：上面那条实盘断言依赖盘上**恰好**有一棵 enterprise-ui-* 副本树
#   （1104 就是靠它抓到「只认直接子目录」的老判据漏了四层深的 shunqi/Default）。
#   那几棵被清掉之后，实盘断言会自动变绿、缺陷却还在——所以这里用假 TMP 把结构钉死。
import shutil as _sh8b
import time as _time8b
_tmp8b = os.path.join(os.environ.get("TEMP", W), "tidy8b_fixture")
_sh8b.rmtree(_tmp8b, ignore_errors=True)
_prof8b = os.path.join(_tmp8b, "clone", "publish-pipeline", "profiles", "迁移验收B", "shunqi")
_old8b = _time8b.time() - 30 * 86400
for _rel in [os.path.join("Default", "Extension Rules", "000003.log"),
             os.path.join("Default", "Cache", "f.bin"), "Preferences"]:
    _f8b = os.path.join(_prof8b, _rel)
    os.makedirs(os.path.dirname(_f8b), exist_ok=True)
    with open(_f8b, "wb") as _fh:
        _fh.write(b"x")
    os.utime(_f8b, (_old8b, _old8b))
_norm8b = os.path.join(_tmp8b, "clone", "normal_old.txt")
with open(_norm8b, "wb") as _fh:
    _fh.write(b"x")
os.utime(_norm8b, (_old8b, _old8b))
_TMP_OLD8b = tidy.TMP
try:
    tidy.TMP = type(tidy.TMP)(_tmp8b)
    _v8b, _p8b = tidy.temp_purge_candidates(7, blob="")
    _got8b = sorted(os.path.relpath(str(x), _tmp8b).replace(os.sep, "/") for x, _s in _v8b)
finally:
    tidy.TMP = _TMP_OLD8b
# 命中数下限（防「扫了个空所以全绿」）：普通老件必须真的进了候选
_ok8b = (_got8b == ["clone/normal_old.txt"])
if not _ok8b:
    fails.append("8b 嵌套 profile 根没被整棵挡掉（或普通件没进候选）：候选=%s" % _got8b)
print("  %s  8b 结构判定：四层深的 profile 根整棵不进深扫，同树普通老件照常进候选（候选 %s）"
      % ("OK  " if _ok8b else "FAIL", _got8b))
_sh8b.rmtree(_tmp8b, ignore_errors=True)

print("\n=== 9. 源资料外泄探测器（0922 新增，P7：只报告不删）===")
# 名单一旦与两套「会自动删」的名单重叠，唯一表现就是把客户原件交给自动清理，
# 所以先钉名单本身（同第 3 节「防规则漂移」的思路）。
_ov_trash = tidy.SOURCE_DOC_EXTS & tidy.TRASH_EXTS
if _ov_trash:
    fails.append("SOURCE_DOC_EXTS 与 TRASH_EXTS 重叠 %s：源资料会被 C 段按扩展名删" % sorted(_ov_trash))
print("  %s  与 TRASH_EXTS 无重叠（源资料不会被 C 段自动删）" % ("OK  " if not _ov_trash else "FAIL"))
_ov_script = tidy.SOURCE_DOC_EXTS & tidy.SCRIPT_EXTS
if _ov_script:
    fails.append("SOURCE_DOC_EXTS 与 SCRIPT_EXTS 重叠 %s" % sorted(_ov_script))
print("  %s  与 SCRIPT_EXTS 无重叠" % ("OK  " if not _ov_script else "FAIL"))
_need = {".pdf", ".docx", ".xlsx", ".pptx"}
if not _need <= tidy.SOURCE_DOC_EXTS:
    fails.append("SOURCE_DOC_EXTS 缺 %s（0921 示例企业D客户原件事故正是 .pdf）"
                 % sorted(_need - tidy.SOURCE_DOC_EXTS))
print("  %s  pdf/docx/xlsx/pptx 四种客户原件格式都在名单里"
      % ("OK  " if _need <= tidy.SOURCE_DOC_EXTS else "FAIL"))
if tidy.SOURCE_DOC_WARN_BYTES <= 0:
    fails.append("SOURCE_DOC_WARN_BYTES 必须 > 0，否则小体积验证残留会每晚逐条刷屏")
print("  %s  ⚠ 档阈值 %.0f MB > 0（分两档防告警洪水）"
      % ("OK  " if tidy.SOURCE_DOC_WARN_BYTES > 0 else "FAIL", tidy.SOURCE_DOC_WARN_BYTES / 1048576))


def leak_sweep(items, min_bytes=None):
    """在合成目录上跑源资料探测（绝不碰真的 临时文件/）。items = [(名字, 字节数)]"""
    import pathlib
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        root = pathlib.Path(td)
        for nm, size in items:
            (root / nm).write_bytes(b"\0" * size)
        w, i = tidy.source_doc_leaks(root=root, min_bytes=min_bytes)
        return [p.name for p, _s in w], [p.name for p, _s in i]


_MB = 1024 * 1024
_w, _i = leak_sweep([("客户原件.pdf", 6 * _MB), ("baseline.docx", 1024),
                     ("shot.png", 6 * _MB), ("run.js", 6 * _MB)],
                    min_bytes=5 * _MB)
if _w != ["客户原件.pdf"]:
    fails.append("⚠ 档应只收大体积源资料，实得 %s" % _w)
print("  %s  ≥阈值 的源资料进 ⚠ 档逐条点名：%s" % ("OK  " if _w == ["客户原件.pdf"] else "FAIL", _w))
if _i != ["baseline.docx"]:
    fails.append("小体积源资料应进汇总档，实得 %s" % _i)
print("  %s  <阈值 的源资料只进汇总档（不逐条报）：%s"
      % ("OK  " if _i == ["baseline.docx"] else "FAIL", _i))
if {"shot.png", "run.js"} & set(_w + _i):
    fails.append("探测器越界管到 png/js（png 归 C 段、js 归脚本归档，重复报＝噪音）")
print("  %s  大体积 png/js 不被本探测器管（各有清理路径，不重复报）"
      % ("OK  " if not ({"shot.png", "run.js"} & set(_w + _i)) else "FAIL"))

# 真盘：0922 已把示例企业D客户原件（23.5 MB PDF，全仓唯一副本）搬去 企业配图/示例企业D/_原件/。
# 这条断言＝「别再有人往可丢弃区丢大体积客户原件」；红了照失败信息搬走即可。
_rw, _ri = tidy.source_doc_leaks()
if _rw:
    fails.append("临时文件/ 下又有 ≥%.0f MB 的源资料（客户原件类）：%s —— 搬到 "
                 "企业配图/<企业>/_原件/ 或 知识库/<企业>知识库/raw/"
                 % (tidy.SOURCE_DOC_WARN_BYTES / 1048576, [p.name for p, _s in _rw]))
print("  %s  真盘 ⚠ 档 0 个（小体积汇总 %d 个；示例企业D原件已搬出 临时文件/）"
      % ("OK  " if not _rw else "FAIL", len(_ri)))

print("\n=== 10. B 段扩面：临时文件 之外的可再生中间物必须进扫描面（1009 用户批准）===")
# 根因（1008 轮实测）：`clean_regen_dirs()` 的扫描根原先只有 `临时文件/` ＋ `find_preview_dirs()`
# （`产物库/**/_preview*`）⇒ 仓库他处的 `__pycache__` 永远不进 B 段，于是「B 段连续 N 晚
# 既没够龄候选、也没清到东西」长期空响，而 ③「扫描面变窄」又因基线够不到 50 而休眠。
# 本节钉五件事：
#   ① 判据 `REGEN_DIR_RE` 一字未动（**扩根 ≠ 放宽「什么算可再生中间物」**，放宽判据就是放宽删除面）；
#   ② 扫描根扩到全仓，按**部件名**剪枝（嵌套的 `profiles`/`产物库`/`runtime`/`_archive` 同样剪掉）；
#   ③ `.agents` 必须在排除名单里——`.agents\skills` 是指向 `.workbuddy\skills` 的**整目录 junction**
#      （本仓 skill 两层正本约定）。Windows 上 `os.path.islink()` 对 junction 返回 False、
#      `os.walk(followlinks=False)` 照样钻进去（1009 本机实测：从 ROOT 起走能拿到
#      `.agents/skills/**` 22 个目录 / 59 个文件＝`.workbuddy/skills` 本体的同一份东西），
#      不排除 ⇒ 同一份文件双计 `examined`、并对第二次 unlink 报错、候选数虚高；
#   ④ `产物库` 与 `临时文件` 从扩面扫描里排除是**防双计**（它们各有专属路径），不是放过它；
#   ⑤ `examined` 仍早于任何删除分支（0920 不变量；`n == old_files` 与 `examined == all_files`
#      同时成立才证明三路既没漏也没重）。
import pathlib as _p10
import re as _re10
import shutil as _sh10
import tempfile as _tf10


def read(name):
    with open(os.path.join(HERE, name), encoding="utf-8") as fh:
        return fh.read()


# (目录相对路径, 够龄文件数, 新文件数, 应进「扩面」扫描, 应进 B 段总账)
# 后两列分开写：`临时文件` 走原有那一路、`产物库` 走 find_preview_dirs 那一路，
# 二者都**不**该出现在扩面结果里（出现了就是双计），但照样进 B 段总账。
_REGEN_SPEC = [
    ("a/__pycache__", 2, 0, True, True),
    ("pp/scripts/__pycache__", 3, 1, True, True),        # 动机目录的真形状（新文件那枚验年龄判据仍生效）
    ("out/__pycache__", 1, 0, True, True),               # out 不排除：B 段只删同名目录里的文件，out 的账本由 guard 的 PROTECTED_NAMES 守
    ("notes/_pv", 1, 0, True, True),                     # 非 __pycache__ 的同族判据也要能扩到
    ("临时文件/_pdf12", 2, 0, False, True),                # 路 1（原有扫描根）
    ("产物库/文档/_preview", 2, 0, False, True),           # 路 3（find_preview_dirs）
    ("产物库/文档/__pycache__", 1, 0, False, True),        # 也归路 3——扩面必须排除 产物库 否则双计
    ("runtime/x/__pycache__", 1, 0, False, False),
    (".agents/skills/__pycache__", 3, 0, False, False),  # junction 位（本节的靶子）
    ("_archive/202609/__pycache__", 1, 0, False, False),
    ("publish-pipeline/profiles/示例企业A/shunqi/__pycache__", 1, 0, False, False),
    ("企业配图/示例企业A/__pycache__", 1, 0, False, False),
    ("导出整体包/__pycache__", 1, 0, False, False),
    ("node_modules/p/__pycache__", 1, 0, False, False),
    ("知识库/k/__pycache__", 1, 0, False, False),
    ("chrome-win64/__pycache__", 1, 0, False, False),
    (".git/x/__pycache__", 1, 0, False, False),
    ("auth-state/__pycache__", 1, 0, False, False),
    ("input/__pycache__", 1, 0, False, False),
]


def build_synth_regen_tree():
    """按 _REGEN_SPEC 造合成树：够龄文件的 mtime 拨到 10 天前，新文件保持现在。

    ⚠ 计数由**规格表**推出来，不从盘上走一遍——从盘上数就等于用被测实现的口径验它自己。
    """
    root = _p10.Path(_tf10.mkdtemp(prefix="tidyB10_"))
    old_ts = time.time() - 10 * 86400
    for rel, n_old, n_new, _in_ex, _in_clean in _REGEN_SPEC:
        d = root.joinpath(*rel.split("/"))
        d.mkdir(parents=True, exist_ok=True)
        for i in range(n_old):
            f = d / ("old_%d.pyc" % i)
            f.write_bytes(b"x")
            os.utime(f, (old_ts, old_ts))
        for i in range(n_new):
            (d / ("new_%d.pyc" % i)).write_bytes(b"y")
    return {
        "root": root,
        "old_files": sum(r[1] for r in _REGEN_SPEC if r[4]),
        "fresh_files": sum(r[2] for r in _REGEN_SPEC if r[4]),
        "all_files": sum(r[1] + r[2] for r in _REGEN_SPEC if r[4]),
        "in_extra": {r[0] for r in _REGEN_SPEC if r[3]},
        "in_clean": {r[0] for r in _REGEN_SPEC if r[4]},
    }


def _chk10(label, cond):
    if not cond:
        fails.append("B 段扩面: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))


def got_overlap_with_preview_dirs(root):
    """扩面结果与 find_preview_dirs 的重叠度（含祖先/后代关系）——防双计的直接度量。"""
    pv = [str(p) for p in tidy.find_preview_dirs(root=root)]
    ex = [str(p) for p in tidy.regen_extra_candidates(root=root)]
    same = len(set(pv) & set(ex))
    nested = sum(1 for a in pv for b in ex
                 if a != b and (a.startswith(b + os.sep) or b.startswith(a + os.sep)))
    return same + nested


mk = build_synth_regen_tree()
rel_str = lambda p: p.relative_to(mk["root"]).as_posix()
got = {rel_str(p) for p in tidy.regen_extra_candidates(root=mk["root"],
                                                       exclude=tidy.REGEN_EXCLUDE_PARTS)}
_chk10("扩面结果与规格表逐项相等（既不多也不少）", got == mk["in_extra"])
_chk10("pp/scripts/__pycache__ 被看见", "pp/scripts/__pycache__" in got)
_chk10("out/__pycache__ 被看见（out 不进排除名单：账本由 guard 守，B 段只删同名目录里的文件）",
       "out/__pycache__" in got)
for bad in ("runtime/x/__pycache__", ".agents/skills/__pycache__", "_archive/202609/__pycache__",
            "publish-pipeline/profiles/示例企业A/shunqi/__pycache__",
            "企业配图/示例企业A/__pycache__", "导出整体包/__pycache__", "产物库/文档/__pycache__",
            "临时文件/_pdf12", "node_modules/p/__pycache__", "知识库/k/__pycache__",
            "chrome-win64/__pycache__", ".git/x/__pycache__", "auth-state/__pycache__",
            "input/__pycache__"):
    _chk10("排除项按部件名剪枝：%s 不许被看见" % bad,
           not any(bad in g for g in got))
# 三路汇总：够龄只进 n、新文件只进 examined；examined==总数 同时证明三路既不漏也不重
stats = {}
n, sz = tidy.clean_regen_dirs(apply=False, cutoff_ts=time.time() - 7 * 86400,
                              root_override=mk["root"], stats=stats)
_chk10("够龄候选 n == 规格表够龄数（%d）" % mk["old_files"], n == mk["old_files"])
_chk10("examined == 规格表总文件数（%d）＝三路既没漏也没双计" % mk["all_files"],
       stats["examined"] == mk["all_files"])
_chk10("年龄判据仍生效：新文件（mtime=现在）不进 n 但进 examined",
       stats["examined"] - n == mk["fresh_files"] and mk["fresh_files"] == 1)
_chk10("与 find_preview_dirs 不双计：产物库 下同名目录只计一次",
       got_overlap_with_preview_dirs(mk["root"]) == 0)
src = read("tidy_workspace.py")
_chk10("源码断言：排除名单里必须有 .agents（junction 双计是本仓踩过的坑）",
       '".agents"' in src.replace("'", '"') and "REGEN_EXCLUDE_PARTS" in src)
_chk10("REGEN_DIR_RE 一字未动（扩根不许顺手放宽判据）",
       tidy.REGEN_DIR_RE.pattern == r"^(_pdf\d*|_pv|_preview.*|_t\d+|__pycache__)$")
# 变体证明：把 .agents 从排除名单删掉 ⇒ 上面那组断言必须红（探针不红＝本节是假绿）
def variant_fails(const_name, drop):
    """在生产源码里删掉 <const_name> 字面量中的 `"<drop>",`，导入变异体跑同一组扩面断言。

    返回 True ＝变异体确实判负（说明这条排除是**承重**的）。
    三种情况一律判负（返回 False）：字面量找不到 / 那个 token 不在里面 / 变异后模块里它还在
    / 变异体仍给出与规格表一致的结果。
    """
    src_txt = read("tidy_workspace.py")
    m = _re10.search(r"%s = frozenset\(\{(.*?)\}\)" % _re10.escape(const_name), src_txt, _re10.S)
    if not m:
        return False
    tok = '"%s",' % drop
    if tok not in m.group(1):
        return False
    mutated = src_txt[:m.start(1)] + m.group(1).replace(tok, "", 1) + src_txt[m.end(1):]
    vroot = _p10.Path(_tf10.mkdtemp(prefix="tidyB10v_")) / "v" / "v"   # 三层 ⇒ 变异体的 ROOT 落在临时目录，不指向真仓
    vroot.mkdir(parents=True)
    vfp = vroot / "variant_tidy_workspace.py"
    try:
        vfp.write_text(mutated, encoding="utf-8")
        vspec = importlib.util.spec_from_file_location("tidy_variant", str(vfp))
        vmod = importlib.util.module_from_spec(vspec)
        vspec.loader.exec_module(vmod)
        if drop in getattr(vmod, const_name, frozenset({drop})) or \
                not hasattr(vmod, "regen_extra_candidates"):
            return False                       # 变异没生效 / 变异体压根没这个函数
        vgot = {rel_str(p) for p in
                vmod.regen_extra_candidates(root=mk["root"], exclude=getattr(vmod, const_name))}
        return vgot != mk["in_extra"]
    finally:
        _sh10.rmtree(vroot.parent.parent, ignore_errors=True)


_var_red = variant_fails("REGEN_EXCLUDE_PARTS", drop=".agents")
_chk10("变体证明：从排除名单删掉 .agents ⇒ 上面那组断言判负（实测＝%s；不判负＝这条排除没承重）"
       % _var_red, _var_red)

# 真盘：扩面扫的是本机仓库，量出来的数只打印不断言（数量是易变量，现算）
_real = tidy.regen_extra_candidates()
_real_rel = sorted(_p10.PurePath(str(p)).relative_to(str(tidy.ROOT)).as_posix() for p in _real)
_real_files = sum(1 for p in _real for f in p.rglob("*") if f.is_file())
_chk10("真盘：动机目录 publish-pipeline/scripts/__pycache__ 已进扫描面",
       "publish-pipeline/scripts/__pycache__" in _real_rel)
_chk10("真盘：候选里没有 .agents（junction 双计位）",
       not any(".agents" in _p10.PurePath(r).parts for r in _real_rel))
_chk10("真盘：候选里没有 临时文件/产物库（各有专属路径，防双计）",
       not any({"临时文件", "产物库"} & set(_p10.PurePath(r).parts) for r in _real_rel))
_chk10("真盘：每个候选都不落在 PROTECTED_PARTS 里（否则 guard 每晚只报 ⚠ 跳过、白扫）",
       all(not (set(str(p).split(os.sep)) & set(tidy.PROTECTED_PARTS)) for p in _real))
print("  现算  真盘扩面目录 %d 个 / 文件 %d 个：%s" % (len(_real), _real_files, _real_rel))
_sh10.rmtree(mk["root"], ignore_errors=True)

print("\n=== 11. 引用保护语料不再含「按日期的历史日志」（1009 用户批准：7 天规则不许被历史日志架空）===")
# 为什么要动这条判据（取证＝产物库/文档/工作空间瘦身-20261009.md 第五节与 8.2）：
# `_archive/` 在 .gitignore 里、git 0 个追踪文件 ⇒ 引用保护是**唯一**安全网；而语料原先把
# `.workbuddy/memory/2026-09-XX.md` 这类**当日流水**也算进去，配上「历史日志不改写」那条规则，
# 结果＝任何归档路径只要在当天日志里被写过一次就永久免清。连续七晚实测：够龄 2,611 个 ⇒
# 只清 136 个、罩住 2,475 个（≈162.9 MB，占 `_archive` 现存 99%），7 天保留形同虚设。
# 0921 那句「历史日志属历史记录，不改」讲的是**别重写历史内容**，不等于**日志里的字面路径永久拥有保护权**。
# 1009 用户判定把后者摘出去：保护面只剩 活文档（AGENTS.md／规范/*.md／.workbuddy/skills/**/*.md）
# ＋ 项目记忆 MEMORY.md ＋ Agent 记忆库主题文件。本节钉五件事：
#   ① 摘出侧（日志里独有的片段确实不在语料里，且旧语料里确实有＝证明摘出起了作用）
#   ② 不摘侧（防误伤：MEMORY.md 与主题记忆文件仍在，0921 用户点名的活回滚指引仍在）
#   ③ 另一面 `rule_doc_blob()`（「被点名脚本」的语料）一字不变——那是另一个判断
#   ④ 与常驻报表器 `工具脚本/tidy_archive_overdue.py` 逐文件对账（两处实现互相验）
#   ⑤ 变体证明：把过滤器换成「全收」⇒ ① 必须红（本仓规矩：先证明探针能红，再下结论）
import pathlib as _p11
import tempfile as _tf11

_W11 = _p11.Path(W)


def _chk11(label, cond):
    if not cond:
        fails.append("引用保护语料（1009 摘出历史日志）: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))


# —— 判据本体：常量存在 + 语义（`MEMORY.md`／`2026-9-18.md`／带尾巴的名字都不算日志）
_chk11("DAILY_LOG_RE 只认 `YYYY-MM-DD.md`",
       bool(tidy.DAILY_LOG_RE.match("2026-09-18.md"))
       and not tidy.DAILY_LOG_RE.match("MEMORY.md")
       and not tidy.DAILY_LOG_RE.match("2026-9-18.md")
       and not tidy.DAILY_LOG_RE.match("2026-09-18.md.bak")
       and not tidy.DAILY_LOG_RE.match("notes-2026-09-18.md"))


def _read11(p):
    return p.read_text(encoding="utf-8", errors="replace")


def _rule_face_text():
    """规则面（`rule_doc_blob()` 的扫描面）现读拼接——断言 ③ 的「改动前的内容」由盘上算出来，不采信任何记忆里的哈希。"""
    files = [_W11 / "AGENTS.md"]
    files += sorted((_W11 / "规范").glob("*.md"))
    files += sorted((_W11 / ".workbuddy" / "skills").rglob("*.md"))
    return "\n".join(_read11(p) for p in files if p.is_file())


def _face(include_daily):
    """测试侧**独立**枚举的语料面（照 1009 判据写全五个扫描面）。
    ⚠ 刻意不调 tidy 的选文件函数——用被测实现的口径验它自己＝假绿（同第 10 节 `_REGEN_SPEC` 的思路）。"""
    files = [_W11 / "AGENTS.md"]
    files += sorted((_W11 / "规范").glob("*.md"))
    files += sorted((_W11 / ".workbuddy" / "skills").rglob("*.md"))
    files += [p for p in sorted((_W11 / ".workbuddy" / "memory").glob("*.md"))
              if include_daily or not tidy.DAILY_LOG_RE.match(p.name)]
    files += sorted((_W11 / "产物库" / "文档" / "Agent记忆库").glob("*.md"))
    return [p for p in files if p.is_file()]


def _frags_of(blob):
    """按**给定** blob 现算片段集合：生产侧带模块级缓存，这里绕开它并在结束后**原样还原**——
    缓存语义是第 7 节与 `--apply` 那晚在用的东西，被本节污染的表现是后面拿到一份陈旧片段集。"""
    old = tidy._archive_frag_cache
    tidy._archive_frag_cache = None
    try:
        return set(tidy.archive_ref_fragments(blob))
    finally:
        tidy._archive_frag_cache = old


_daily11 = [p for p in _face(True) if tidy.DAILY_LOG_RE.match(p.name)]
_live11 = _face(False)
_old_blob11 = ("\n".join(_read11(p) for p in _live11) + "\n"
               + "\n".join(_read11(p) for p in _daily11))      # 摘出前的语料＝新语料 ＋ 按日期日志
_prod_blob11 = tidy.archive_ref_blob()
_prod_frags11 = _frags_of(_prod_blob11)
_old_frags11 = _frags_of(_old_blob11)
_only_daily11 = sorted(_old_frags11 - _prod_frags11)          # 只有历史日志才产生的片段＝被摘出去的那批


def pick_fragment_present_only_in(name):
    """取一份按日期日志（`name`）里出现、而**任何活文档都没有**的 `_archive` 片段；没有则 None。"""
    log = _W11 / ".workbuddy" / "memory" / name
    if not log.is_file():
        return None
    uniq = _frags_of(_read11(log)) - _frags_of("\n".join(_read11(p) for p in _live11))
    return sorted(uniq, key=lambda s: (-len(s), s))[0] if uniq else None


frag_only_in_daily = pick_fragment_present_only_in("2026-09-18.md")
_chk11("① 摘出侧：`2026-09-18.md` 里那段只属于日志的片段 %s 不在生产语料里（取不到片段＝本节空转，判负）"
       % (frag_only_in_daily,),
       frag_only_in_daily is not None and frag_only_in_daily not in _prod_frags11)
_chk11("① 摘出侧：同一片段在「含历史日志的旧语料」里确实存在（＝这次摘出真的动了，不是恒真）",
       frag_only_in_daily is not None and frag_only_in_daily in _old_frags11)
_chk11("① 摘出侧：语料清单里没有任何按日期的日志文件（%d 份日志一份都不许混进来）" % len(_daily11),
       not [p for p in tidy.archive_ref_corpus_paths() if tidy.DAILY_LOG_RE.match(_p11.Path(str(p)).name)])

# ② 不摘侧（防误伤）：摘错一面的代价＝被点名的回滚路径今夜起真会被清，而 `_archive` 不可回滚
for _must11 in ("memory-backup-20260915", "derived-style-book-retired-20260918"):
    _chk11("② 不摘侧：活文档点名的 `%s` 仍在语料里（0921 用户点名的活回滚指引）" % _must11,
           any(_must11 in f for f in _prod_frags11))
_paths11 = {str(p) for p in tidy.archive_ref_corpus_paths()}
_chk11("② 不摘侧：应用侧项目记忆 MEMORY.md 在语料清单里",
       str(_W11 / ".workbuddy" / "memory" / "MEMORY.md") in _paths11)
_chk11("② 不摘侧：Agent 记忆库主题文件在语料清单里（少这一整块＝主题记忆里写的回滚指引集体失去保护）",
       any("Agent记忆库" in p for p in _paths11))
_chk11("② 不摘侧：规则面（AGENTS.md／规范／skills）产生的片段全部仍在语料里（摘错那一面的兜底）",
       _frags_of(_rule_face_text()) <= _prod_frags11)
# 结构钉：语料＝规则面 + 清单里那批文件的正文，逐字（顺序也钉住；谁往清单里塞回日志、或换扫描顺序都会红）
_parts11 = []
for _p11x in tidy.archive_ref_corpus_paths():
    try:
        _parts11.append(_read11(_p11.Path(str(_p11x))))
    except OSError:
        continue
_chk11("结构：archive_ref_blob() == rule_doc_blob() + archive_ref_corpus_paths() 正文（逐字）",
       _prod_blob11 == tidy.rule_doc_blob() + "\n" + "\n".join(_parts11))
_chk11("缓存语义：archive_ref_blob() 两次调用返回同一对象（整轮只读一遍语料）",
       tidy.archive_ref_blob() is tidy.archive_ref_blob())
_chk11("语料不许空转：片段集非空（%d 条）且记忆那一半确实给 blob 增加了内容" % len(_prod_frags11),
       bool(_prod_frags11) and len(_prod_blob11) > len(tidy.rule_doc_blob()))

# Agent 记忆库正本缺失 ⇒ 必须抛错，不许退化成「没人被保护」（1009 前后同一条 fail-loud）
_fake_root = _p11.Path(_tf11.mkdtemp(prefix="tidy11root_")) / "v" / "v"
_fake_root.mkdir(parents=True)
(_fake_root / ".workbuddy" / "memory").mkdir(parents=True)
(_fake_root / ".workbuddy" / "memory" / "MEMORY.md").write_text("_archive/209912/fake\n", encoding="utf-8")
_old_root11 = tidy.ROOT
tidy.ROOT = _fake_root
_raised11 = False
try:
    tidy.archive_ref_corpus_paths()
except RuntimeError:
    _raised11 = True
finally:
    tidy.ROOT = _old_root11
    _sh10.rmtree(_fake_root.parent.parent, ignore_errors=True)
_chk11("fail-loud：Agent 记忆库正本缺失 ⇒ archive_ref_corpus_paths() 抛 RuntimeError（不许当成「什么都没人被罩」）",
       _raised11)

# ③ 另一面不许动：`rule_doc_blob()` 是「被文档点名的脚本」的语料，那是另一个判断（记忆里全是示例假名字）
_chk11("③ rule_doc_blob() 与规则面现读结果逐字相同（＝这次改动一个字节都没碰到那一面）",
       tidy.rule_doc_blob() == _rule_face_text())

# ④ 与常驻报表器对账（两处独立实现互相验；数字一律现算，别抄本报告里的手写数）
def _protected_set(blob):
    """够龄、非回收区豁免、且被**生产判据**罩住的文件（相对路径→字节）。
    匹配走 `tidy.archive_item_protected`（不另起口径），只是把语料换成传进来的那份。"""
    old = tidy._archive_frag_cache
    tidy._archive_frag_cache = _frags_of(blob)
    try:
        base = tidy.ARCHIVE.resolve()
        cutoff = time.time() - 7 * 86400
        out = {}
        for root, _d, fs in os.walk(tidy.ARCHIVE):
            for f in fs:
                p = _p11.Path(root) / f
                try:
                    st = p.stat()
                except OSError:
                    continue
                if st.st_mtime >= cutoff:
                    continue
                if not tidy.archive_item_protected(p, blob):
                    continue
                try:
                    rel = "/".join(p.resolve().relative_to(base).parts)
                except ValueError:
                    continue
                if rel.startswith(tidy.ARCHIVE_PURGE_ALLOW):
                    continue
                out[rel] = st.st_size
        return out
    finally:
        tidy._archive_frag_cache = old


# 1014：④ 比的是「按日期历史日志摘出/不摘出」这一层语料差异；引用保护的 14 天过期日是**另一条**判据。
#   不暂时摘掉上限，20 多天的档案会全因超期失去保护 ⇒ 摘出前后差集恒空 ⇒ 这条断言悄悄变成假绿。
_cap11 = tidy.ARCHIVE_PROTECT_MAX_DAYS
tidy.ARCHIVE_PROTECT_MAX_DAYS = 10 ** 9
_before11 = _protected_set(_old_blob11)
_after11 = _protected_set(_prod_blob11)
_lost11 = set(_before11) - set(_after11)
_gained11 = set(_after11) - set(_before11)


def _only_daily_covered(rel):
    """该文件摘出前罩住它的片段是否**全部**只出自按日期历史日志（用报表器的片段图判）。"""
    parts = rel.split("/")
    hit = False
    for i in range(1, len(parts) + 1):
        cand = ("_archive/" + "/".join(parts[:i])).lower()
        if cand not in _old_frags11:
            continue
        hit = True
        if _flive11.get(cand):
            return False                      # 有一条活文档片段罩着 ⇒ 它不该因为这次改动失去保护
    return hit


spec_ov11 = importlib.util.spec_from_file_location("ov11", os.path.join(W, "工具脚本", "tidy_archive_overdue.py"))
ov11 = importlib.util.module_from_spec(spec_ov11)
spec_ov11.loader.exec_module(ov11)
ov11.import_production()
# ⚠ 1014 实测到的坑：报表器 `import_production()` 走的是普通 `import tidy_workspace`，而本测试用
#   `spec_from_file_location("tidy", …)` 另起了一个实例 ⇒ **同一份源码在进程里有两份模块对象**。
#   只抬 `tidy` 的上限，报表器那侧仍按 14 天算 ⇒ ④ 的「两边对账」必然漂（本次就是这么抓到的）。
if ov11.T is tidy:
    _cap11b = None                                  # 同一实例（换机/改加载方式后可能成立），不必二次抬
else:
    _cap11b = ov11.T.ARCHIVE_PROTECT_MAX_DAYS
    ov11.T.ARCHIVE_PROTECT_MAX_DAYS = 10 ** 9
_root11 = ov11.load_root()
_fsrc11, _flive11, _ncorpus11 = ov11.build_frag_map(ov11.corpus_files(_root11), _root11)
_groups11, _st11 = ov11.collect(tidy.ARCHIVE, 7, _prod_blob11)
_nstrict11 = ov11.strictness(_groups11, _fsrc11, _flive11)
_bad_lost11 = [k for k in _lost11 if not _only_daily_covered(k)]
_chk11("④ 对账：失去保护 %d 个文件，逐个都只在按日期历史日志里被点过名（混进活文档片段的＝%d，必须 0）"
       % (len(_lost11), len(_bad_lost11)), bool(_lost11) and not _bad_lost11 and not _gained11)
_chk11("④ 对账：报表器现算受保数（%d）== 本节独立走盘的摘出后受保数（%d）" % (_st11["protected"], len(_after11)),
       _st11["protected"] == len(_after11))
_chk11("④ 对账：摘出后「严格口径」必须归 0 组（非 0＝报表面与生产语料面各说各话）；片段图也不许有罩不住却受保的文件",
       _nstrict11 == 0 and _st11["no_frag"] == 0)
tidy.ARCHIVE_PROTECT_MAX_DAYS = _cap11
if _cap11b is not None:
    ov11.T.ARCHIVE_PROTECT_MAX_DAYS = _cap11b
print("  ④ 全程把两份模块实例（测试侧 tidy／报表器侧 tidy_workspace）的保护期上限暂时摘掉——"
      "本段只比语料面，年龄上限另有 7b 专测")
_lost_bytes11 = sum(_before11[k] for k in _lost11)
_by_group11 = {}
for _k11 in _lost11:
    _by_group11.setdefault("/".join(_k11.split("/")[:2]), [0, 0])[0] += 1
    _by_group11["/".join(_k11.split("/")[:2])][1] += _before11[_k11]
print("  现算  受保 %d → %d 个（失去 %d 个 / %s B）｜报表器：罩住 %d 个 / %d 组 / 严格口径 %d 组"
      % (len(_before11), len(_after11), len(_lost11), format(_lost_bytes11, ","),
         _st11["protected"], len(_groups11), _nstrict11))
print("  现算  失去保护的分组：%s"
      % sorted(_by_group11.items(), key=lambda kv: (-kv[1][0], kv[0])))
print("  现算  语料体积：旧 %s 字符 → 新 %s 字符｜片段：旧 %d → 新 %d 条（摘出 %d 条）"
      % (format(len(_old_blob11), ","), format(len(_prod_blob11), ","),
         len(_old_frags11), len(_prod_frags11), len(_only_daily11)))

# ⑤ 变体证明：把过滤器换成「全收」（＝摘出前的 `glob("*.md")` 行为），① 必须红
def variant_daily_filter_reverted_fails():
    """返回 True＝变异体确实让「摘出侧」判负（说明这层过滤承重）。
    找不到 token／变异没生效／变异体仍判绿，一律返回 False（＝本节不许假绿）。"""
    src_txt = read("tidy_workspace.py")
    tok = "if not DAILY_LOG_RE.match(p.name)"
    if src_txt.count(tok) != 1:
        return False
    vroot = _p11.Path(_tf11.mkdtemp(prefix="tidy11v_")) / "v" / "v"
    vroot.mkdir(parents=True)
    vfp = vroot / "variant_tidy_workspace.py"
    try:
        vfp.write_text(src_txt.replace(tok, "if True", 1), encoding="utf-8", newline="\n")
        vspec11 = importlib.util.spec_from_file_location("tidy11_variant", str(vfp))
        vmod = importlib.util.module_from_spec(vspec11)
        vspec11.loader.exec_module(vmod)
        vmod.ROOT = _W11                                  # 变异体读**真仓**语料（只换判据，不换扫描对象）
        vpaths = list(vmod.archive_ref_corpus_paths())
        if not any(tidy.DAILY_LOG_RE.match(_p11.Path(str(x)).name) for x in vpaths):
            return False                                  # 变异没生效（日志没被收进来）
        vfrags = set(vmod.archive_ref_fragments(vmod.archive_ref_blob()))
        return frag_only_in_daily is not None and frag_only_in_daily in vfrags
    finally:
        _sh10.rmtree(vroot.parent.parent, ignore_errors=True)


_var11 = variant_daily_filter_reverted_fails()
_chk11("⑤ 变体证明：把过滤器换成 glob(\"*.md\")（＝不摘）⇒ ① 判负（不判负＝这层过滤没承重、本节是假绿）", _var11)


print("\n=== 12. 引用保护语料的运行时地板（1009 review I2：读不到语料 ≠ 没人被保护）===")
# 为什么必须有这道地板（爆破半径＝1009 review 实测，⚠ 当日数不作现行值）：原先五个声明面里只有
# 「Agent 记忆库正本不是目录」带 RuntimeError，其余各面都是 glob()——目录改名／整面读不到时**返回空**，
# 而空语料在报告里的表现就是「没有任何归档路径被点名」⇒ purge 照跑并真删：
#   · 记忆库存在但为空 ⇒ `_archive` 可清 505 → 738 个 / 14.1 MB
#   · `规范/` 改名 ⇒ 996 个 / 70.7 MB
#   · 整份语料读不到 ⇒ 全部 2,475 个 / 162.9 MB
# `_archive/` 在 .gitignore 里、git 0 个追踪文件 ⇒ 引用保护是唯一安全网，每一面都必须**响**。
# 本节钉四件事：①五面各枚举 ≥1 文件且各可读 ≥1（真盘）②规范面指到不存在的名字 ⇒ 抛（变异体，
# 只改内存里的源码，不动盘）③记忆库存在但为空 ⇒ 抛、五面齐全的控制组 ⇒ 不抛（同一把尺子两侧对照）
# ④五面都读得出却抓不出任何 `_archive` 片段 ⇒ 抛；面内单个文件读不了（目录冒充 .md）⇒ 不拖垮整轮。
import ast as _ast12                # noqa: E402  （第 14 节的 os.walk 钩子也用它）
import pathlib as _p12              # noqa: E402
import subprocess as _sp12          # noqa: E402
import tempfile as _tf12            # noqa: E402

_SRC12 = read("tidy_workspace.py")


def _chk12(label, cond):
    if not cond:
        fails.append("引用保护语料地板（I2）: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))


def _ns12(src_text):
    """在给定源码上 exec 一份**独立命名空间**（自带一份模块级缓存，绝不污染 tidy 本体）。"""
    ns = {"__file__": os.path.join(HERE, "tidy_workspace.py"), "__name__": "tidy_guard_variant12"}
    exec(compile(src_text, "tidy_workspace.py（第 12 节变异体）", "exec"), ns)
    return ns


def _exc(fn):
    """跑一下，把抛出来的异常原样交回来（没抛＝None）——断言只认 RuntimeError 这一种响法。"""
    try:
        fn()
    except BaseException as e:          # noqa: BLE001  取证用：别的异常形态也要能看见
        return e
    return None


def _floor12(fn):
    return isinstance(_exc(fn), RuntimeError)


_FACE_REF = "_archive/209912/fake-rollback-dir\n"      # 让片段集非空的合成引用（不落进任何真目录）
_FACE_REF_MISSING = "无引用\n"


def _mkface12(root, rel, files):
    d = root.joinpath(*rel.split("/"))
    d.mkdir(parents=True, exist_ok=True)
    for name, body in files.items():
        (d / name).write_text(body, encoding="utf-8")


def _fake_corpus_root12(tag, agentmem=True, mention=True, ruleface=True, extra_bad_dir=False):
    """按**五个声明面**搭一棵合成语料根（只在系统临时目录里，不碰工作空间）。

    agentmem=False ⇒ 记忆库目录在、里面一个 .md 都没有（＝I2 那条没人拦的形状）；
    ruleface=False ⇒ `规范/` 空目录（AGENTS.md 与 skills 照常）；
    mention=False  ⇒ 每面都读得出、却没有任何一条 `_archive` 引用（只有那份按日期日志里有）；
    extra_bad_dir  ⇒ 往 `规范/` 里塞一个**名字叫 `坏目录.md` 的目录**（glob 会收它、read_text 必抛 OSError）。
    """
    root = _p12.Path(_tf12.mkdtemp(prefix=tag)) / "w"
    root.mkdir(parents=True, exist_ok=True)        # 合成根本身要先存在，否则 AGENTS.md 写不进去
    body = _FACE_REF if mention else _FACE_REF_MISSING
    (root / "AGENTS.md").write_text(body, encoding="utf-8")
    if ruleface:
        _mkface12(root, "规范", {"a.md": body})
        if extra_bad_dir:
            (root / "规范" / "坏目录.md").mkdir()
    else:
        (root / "规范").mkdir(parents=True, exist_ok=True)
    _mkface12(root, ".workbuddy/skills/s", {"SKILL.md": body})
    _mkface12(root, ".workbuddy/memory", {"MEMORY.md": body,
                                          "2026-09-18.md": "_archive/209913/log-only\n"})
    if agentmem:
        _mkface12(root, "产物库/文档/Agent记忆库", {"m.md": body})
    else:
        (root / "产物库" / "文档" / "Agent记忆库").mkdir(parents=True, exist_ok=True)
    return root


# ① 真盘：五个声明面都在、各自既枚举到文件又读得出来
_faces12 = tidy.corpus_faces()
_chk12("声明面清单＝规则面 3 ＋ 记忆面 2，且顺序固定（谁加/换一面都必须先在本节登记）",
       [n for n, _f in _faces12] == list(tidy.RULE_DOC_FACE_NAMES) + list(tidy.MEMORY_CORPUS_FACE_NAMES))
for _n12, _f12 in _faces12:
    _chk12("真盘面「%s」枚举 ≥1 个文件、且地板放行（现算 %d 个）" % (_n12, len(_f12)),
           len(_f12) >= 1 and bool(tidy.corpus_face_texts([(_n12, _f12)])))

# ② 变体（in-process，不动盘）：把规范面的 glob 指到一个不存在的名字 ⇒ 两面都必须抛
_TOK12 = 'sorted((ROOT / "规范").glob("*.md"))'
_ns12bad = _ns12(_SRC12.replace(_TOK12, 'sorted((ROOT / "规范NOTEXIST-1009").glob("*.md"))', 1)) \
    if _SRC12.count(_TOK12) == 1 else None
_chk12("变体锚点唯一（`corpus_faces()` 里规范面就写这一处）", _SRC12.count(_TOK12) == 1)
_chk12("变体：规范面指到不存在的名字 ⇒ rule_doc_blob() 抛 RuntimeError（旧实现＝静默当成「没有规则文档」）",
       _ns12bad is not None and _floor12(_ns12bad["rule_doc_blob"]))
_chk12("变体（同一棵变异体）：archive_ref_blob() 也抛（引用保护不许带着缺口去 --apply）",
       _ns12bad is not None and _floor12(_ns12bad["archive_ref_blob"]))

# ③ 记忆库「存在但为空」（I2 点名的那条洞）—— 抛；五面齐全的控制组 —— 不抛
_ns12empty = _ns12(_SRC12)
_ns12empty["ROOT"] = _fake_corpus_root12("tidy12empty_")
_ns12hole = _ns12(_SRC12)
_ns12hole["ROOT"] = _fake_corpus_root12("tidy12hole_", agentmem=False)
_chk12("地板：控制组（合成根五面齐全）archive_ref_blob() 不抛",
       _exc(_ns12empty["archive_ref_blob"]) is None)
_chk12("地板：记忆库目录在、里面 0 个 .md ⇒ archive_ref_blob() 抛 RuntimeError（旧实现＝738 个照清）",
       _floor12(_ns12hole["archive_ref_blob"]))

# ④ 片段集非空：五面都读得出却没有任何 `_archive` 引用 ⇒ 抛；面内单个文件坏掉 ⇒ 不拖垮整轮
_ns12nofrag = _ns12(_SRC12)
_ns12nofrag["ROOT"] = _fake_corpus_root12("tidy12nofrag_", mention=False)
_chk12("地板：整份语料抓不出一条 `_archive` 片段 ⇒ archive_ref_blob() 抛（片段集为空＝保护面为 0）",
       _floor12(_ns12nofrag["archive_ref_blob"]))
_ns12badfile = _ns12(_SRC12)
_ns12badfile["ROOT"] = _fake_corpus_root12("tidy12badfile_", extra_bad_dir=True)
_chk12("逐文件 OSError 仍只跳该文件：`规范/坏目录.md`（同名目录）不拖垮整轮、也不放行地板",
       _exc(_ns12badfile["archive_ref_blob"]) is None)
_ns12norule = _ns12(_SRC12)
_ns12norule["ROOT"] = _fake_corpus_root12("tidy12norule_", ruleface=False)
_chk12("地板：`规范/` 空目录 ⇒ rule_doc_blob() 抛（「被点名脚本」的语料一起塌，脚本归档判据跟着失真）",
       _floor12(_ns12norule["rule_doc_blob"]))
_chk12("地板只加检查、不动判据本体：ARCHIVE_REF_RE 与 DAILY_LOG_RE 的字面都还在",
       "_archive[/\\\\][^" in _SRC12 and 'DAILY_LOG_RE = re.compile(r"^\\d{4}-\\d{2}-\\d{2}\\.md$")' in _SRC12)

print("\n=== 13. B 段路由②的删除面不许碰 git 追踪内容（1009 review M1）===")
# 来历：Task 5 把 B 段的**扫描根**扩到全仓 `REGEN_DIR_RE` 同名目录（判据一字未动）。`__pycache__`
# 在 .gitignore 里、删了只是缓存；同族的 `_pv`/`_pdf*`/`_preview*`/`_t\d+` **不在**忽略名单——
# 谁手工建一个这样的目录并入库，两天后就会被 B 段清空，而 `_archive` 之外没有任何回滚路径。
# 1009 实测：`git ls-files` 里这类路径 0 条、真盘路由②候选全是 `__pycache__` ⇒ 本节钉住这个现状。
_GIT12 = os.path.join(W, "runtime", "git", "cmd", "git.exe" if os.name == "nt" else "git")
_REGEN_CACHED_NAMES13 = ("__pycache__",)


def _git_check_ignore(rel):
    """`git check-ignore -q`：0＝该路径被忽略（可再生缓存），1＝**没被忽略**，其余＝出错。"""
    return _sp12.run([_GIT12, "-C", W, "check-ignore", "-q", "--", rel],
                     stdout=_sp12.PIPE, stderr=_sp12.PIPE).returncode


def git_exposed_regen_candidates(cands):
    """路由②候选里「既不是 `__pycache__`、又没被 git 忽略」的那些（这些目录下**可能**有入库内容）。"""
    out = []
    for p in cands:
        name = os.path.basename(str(p))
        if name in _REGEN_CACHED_NAMES13:
            continue
        rel = os.path.relpath(str(p), W).replace(os.sep, "/")
        rc = _git_check_ignore(rel)
        if rc != 0:
            out.append("%s(check-ignore rc=%d)" % (rel, rc))
    return out


def _chk13(label, cond):
    if not cond:
        fails.append("B 段 git 追踪面（M1）: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))


_chk13("git 可执行文件在仓内（`runtime/git`；读不到就判负，不许静默跳过这条）", os.path.isfile(_GIT12))
_r13 = _sp12.run([_GIT12, "-C", W, "ls-files"], stdout=_sp12.PIPE)
_tracked13 = _r13.stdout.decode("utf-8", "replace").splitlines() if _r13.returncode == 0 else None
_in_regen_family13 = [ln for ln in (_tracked13 or [])
                      if any(tidy.REGEN_DIR_RE.match(part) for part in ln.split("/"))]
_chk13("`git ls-files` 读得出、且没有任何追踪文件落在 REGEN_DIR_RE 同名目录下（现算违规 %d 条）"
       % len(_in_regen_family13), bool(_tracked13) and not _in_regen_family13)
_real13 = tidy.regen_extra_candidates()
_exposed13 = git_exposed_regen_candidates(_real13)
_chk13("真盘路由②每个候选要么叫 `__pycache__`、要么被 git 忽略（现算候选 %d 个、违规 %d 个：%s）"
       % (len(_real13), len(_exposed13), _exposed13), not _exposed13)
# 变体证明：喂它一个「同名族但没被忽略」的路径必须报出来，否则上面那条是空跑
_probe13 = _p12.Path(W) / "publish-pipeline" / "_pv_手写样本"
_probe_ok13 = _p12.Path(W) / "publish-pipeline" / "scripts" / "__pycache__"
_chk13("变体：谓词能把「`_pv` 且未被 git 忽略」的目录报成违规（探针能红）",
       git_exposed_regen_candidates([_probe13]) != [])
_chk13("对照：`__pycache__` 永远不算违规（它就是 B 段扩面的动机目录、且已 gitignore）",
       git_exposed_regen_candidates([_probe_ok13]) == [])

print("\n=== 14. 崩溃退出码（I3）与 os.walk 扫描面钩子（M2）===")
# I3：`__main__` 的兜底 handler 抛异常后必须**非零**退出——I2 的地板正走这条路，
#     崩溃若退 0，任何看退出码的消费方都看不见「这轮根本没跑完」。取证两条：
#     ①未变异的副本（main() 第一行就抛）必须 rc != 0；
#     ②把 `sys.exit(1)` 摘掉（＝「吞异常退 0」的事故形态）必须 rc == 0——否则①什么都没证明。
#     ⚠ 台账/规则册的拦截判据＝「日志没有『完成：X → Y』行、`.tidy_history.jsonl` 没多一行」，
#     读的是日志不是退出码（1009 复核过），这条改动不影响那条判据。
# M2：`os.walk` 缺省 `onerror=None` 会把读不到/被拒的子树**无声吃掉**，而 `examined`（F5 ③ 的输入）
#     正是按走出来的目录算的——少一个扫描面＝静默失效（本仓老教训）。判据＝那五个既产 `examined`
#     又可能被剪枝的函数里，每一个 `os.walk(...)` 都必须带 `onerror=`；钩子只**计数**，
#     main 在计数非零时单打一行 ⚠（不折进正常输出、不动 `examined` 的语义）。
_EXAMINED_FUNCS14 = ("find_preview_dirs", "regen_extra_candidates", "clean_regen_dirs",
                     "clean_loose_temp", "archive_script_candidates", "purge_archive",
                     "temp_purge_candidates")


def walk_sites_missing_hook(src_text):
    """AST 版：上面这些函数里**没带 `onerror=`** 的 `os.walk(...)` 调用，返回 (函数名, 行号)。"""
    bad = []
    for fn in [n for n in _ast12.parse(src_text).body
               if isinstance(n, _ast12.FunctionDef) and n.name in _EXAMINED_FUNCS14]:
        for node in _ast12.walk(fn):
            f = getattr(node, "func", None)
            if (isinstance(node, _ast12.Call) and isinstance(f, _ast12.Attribute)
                    and isinstance(f.value, _ast12.Name) and f.value.id == "os"
                    and f.attr == "walk"):
                if not any(k.arg == "onerror" for k in node.keywords):
                    bad.append((fn.name, node.lineno))
    return bad


def _chk14(label, cond):
    if not cond:
        fails.append("崩溃退出码/扫描面钩子: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))


_bad14 = walk_sites_missing_hook(_SRC12)
_chk14("五个产 `examined` 的函数里每个 os.walk 都挂了 onerror 钩子（漏一处＝那棵子树静默消失：%s）"
       % _bad14, not _bad14)
_drm14 = _SRC12.replace("os.walk(ARCHIVE, onerror=note_walk_error)", "os.walk(ARCHIVE)", 1)
_chk14("变体：从 `purge_archive` 摘掉钩子 ⇒ 上面那条必须报出该处（AST 判据能红）",
       _drm14 != _SRC12 and walk_sites_missing_hook(_drm14) != [])
_ns14 = _ns12(_SRC12)
_ns14["WALK_ERRORS"]["count"] = 0
_ns14["WALK_ERRORS"]["sample"] = []
_chk14("零计数＝一个字都不打（钩子不许把每晚的正常输出撑出一行）",
       _ns14["walk_error_warning"]() is None)
for _i14 in range(5):
    _ns14["note_walk_error"](OSError("denied %d" % _i14))
_warn14 = _ns14["walk_error_warning"]()
_chk14("计数非零 ⇒ 单打一行且以「⚠ 告警：」开头（00:00 的转写合同只搬 `⚠ 告警：`/`ℹ` 两类行）",
       isinstance(_warn14, str) and _warn14.startswith("\n⚠ 告警：") and "5" in _warn14)
_chk14("样本数封顶（读不通的子树可能成百上千，别把日志刷爆）",
       len(_ns14["WALK_ERRORS"]["sample"]) <= _ns14["WALK_ERROR_SAMPLE_MAX"])
_chk14("main 接线：每轮先清零、结尾照计数出声（漏一处＝钩子中看不中用）",
       _SRC12.count("reset_walk_errors()") == 2 and "walk_error_warning()" in _SRC12)
# I3 的两条实测（各起一个子进程；副本的 main() 第一行就抛 ⇒ 不做任何扫描、不碰盘）
_EXIT1 = "        sys.exit(1)\n"


def _crash_rc14(mutated_src, tag):
    d = _p12.Path(_tf12.mkdtemp(prefix=tag)) / "v" / "v"    # 三层 ⇒ 副本的 ROOT 落在临时目录，不指向真仓
    d.mkdir(parents=True, exist_ok=True)
    f = d / "tidy_workspace.py"
    f.write_text(mutated_src, encoding="utf-8", newline="\n")
    return _sp12.run([sys.executable, str(f)], stdout=_sp12.PIPE,
                     stderr=_sp12.STDOUT, timeout=180).returncode


_chk14("源码钉：`__main__` 兜底 handler 里的退出码只有一处、且是 sys.exit(1)",
       _SRC12.count(_EXIT1) == 1 and "except Exception as e:  # 定时任务里不要把异常吞掉" in _SRC12)
_crash_src14 = _SRC12.replace("def main():\n",
                              'def main():\n    raise RuntimeError("1009 review I3 探针：模拟崩溃")\n', 1)
_rc14 = _crash_rc14(_crash_src14, "tidy14crash_")
_rc14v = _crash_rc14(_crash_src14.replace(_EXIT1, "        pass\n", 1), "tidy14swallow_")
_chk14("实测：main() 抛异常 ⇒ 进程退出码非零（实得 rc=%s）——I2 的地板走的就是这条路" % _rc14,
       _rc14 != 0)
_chk14("变体证明：把 sys.exit(1) 摘掉（吞异常形态）⇒ 退出码必须回到 0（实得 rc=%s），否则上一条是空跑"
       % _rc14v, _rc14v == 0)

print("=== 15. D 段 · 交付包留新清老（库内两目录 ＋ 交接位；1014 起真删）===")
import io as _io15
import contextlib as _ctx15
import inspect as _ins15
import re as _re15
import tempfile as _tf15
import zipfile as _zp15
from pathlib import Path as _p15

_SRC15 = _p15(os.path.join(HERE, "tidy_workspace.py")).read_text(encoding="utf-8")
fails15 = []


def _chk15(label, cond):
    if not cond:
        fails15.append("D 段: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))


def _zip_bytes(tag=b"payload"):
    buf = _io15.BytesIO()
    with _zp15.ZipFile(buf, "w") as z:
        z.writestr("hello.txt", tag)
    return buf.getvalue()


def _mk_tree15(spec, ledgers=("26", "2026.10.13-r25"), handoff="auto", remote=None):
    """铺一棵假工作空间：库内两个包目录 ＋ publish-pipeline 两份账本 ＋（可选）交接位。

    `spec`＝[(目录名, 文件名, 龄期天数[, 内容 bytes)])；目录名以 `@` 开头＝放**交接位**
    （`@`＝迁移根本身，`@/发布更新包`＝迁移根下那个同名子目录）。
    `handoff`＝"auto" 给一个临时迁移根、None 不给、字符串＝用指定目录。
    `remote`＝直接指定 `.git/config` 里 backup 的 url（测反推的退路用，跳过 handoff 目录创建）。
    """
    root = _p15(_tf15.mkdtemp(prefix="tidy15_"))
    mig = None
    if handoff:
        # 1016 布局：交付物根＝<介质根>\workspace，裸仓单列在 <介质根>\git。交付物根要真建出来——
        # handoff_root() 对它不存在时退 None（那是"介质还没迁移"的合法形态，不是路径写错）。
        media = _p15(_tf15.mkdtemp(prefix="tidy15mig_")) if handoff == "auto" else _p15(handoff)
        mig = media / "workspace"
        mig.mkdir(parents=True, exist_ok=True)
        (media / "git" / "WorkbuddyWorkSpace.git").mkdir(parents=True, exist_ok=True)
        url = remote or str(media / "git" / "WorkbuddyWorkSpace.git")
    if mig is None:
        url = remote or "nowhere/WorkbuddyWorkSpace.git"
    (root / ".git").mkdir(parents=True, exist_ok=True)
    (root / ".git" / "config").write_text('[remote "backup"]\n\turl = %s\n' % url, encoding="utf-8")
    for d, name, age, *rest in spec:
        content = rest[0] if rest else _zip_bytes(name.encode())
        base = (mig if d == "@" else mig / d[2:]) if d.startswith("@") else root / d
        p = base / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content)
        t = time.time() - age * 86400
        os.utime(p, (t, t))
    pp = root / "publish-pipeline"
    pp.mkdir(parents=True, exist_ok=True)
    # 1016：交付物根的子目录名只有一个来源＝config.json 的 usbBackup.workspaceSubdir，
    # 假 root 也得供一份——不供就是「配置读不到 ⇒ 交接位那一半不跑」的真实形态（不是测试偷懒）。
    (pp / "config.json").write_text("{'usbBackup': {'workspaceSubdir': 'workspace'}}".replace(chr(39), chr(34)), encoding="utf-8")
    if ledgers[0] is None:
        (pp / "full-package-versions.json").write_text("{坏", encoding="utf-8")
    else:
        (pp / "full-package-versions.json").write_text(
            json.dumps({"last_issued": int(ledgers[0])}), encoding="utf-8")
    if ledgers[1] is not None:
        (pp / "VERSION.json").write_text(
            json.dumps({"version": ledgers[1]}), encoding="utf-8")
    return root, mig


_F15 = "导出整体包"
_U15 = "发布更新包"
_SP15 = [
    (_F15, "WorkbuddyWorkSpace-V26.zip", 20),      # 族内最大 ＝ 现行号 ⇒ 留
    (_F15, "WorkbuddyWorkSpace-V25.zip", 20),      # <max 且 <账本 26 且够老 ⇒ 清
    (_F15, "WorkbuddyWorkSpace-V3.zip", 1),        # 够新 ⇒ 留（年龄闸）
    (_F15, "WorkbuddyWorkSpace-V2.zip", 20),       # 2<26 ⇒ 清
    (_F15, "示例企业D客户机内容包-20260928.zip", 30),    # 客户侧物料：0929 明确排除在面外
    (_F15, "注意事项.docx", 30, b"not a zip"),     # 非 zip：与本段无关
    (_U15, "PublishCenter-update-2026.10.13-r25.zip", 0),   # 现行包 ⇒ 留
    (_U15, "PublishCenter-update-2026.10.13-r8.zip", 20),   # 同日期 r8<r25（字典序会反过来）
    (_U15, "PublishCenter-update-2026.09.29-r31.zip", 20),
    (_U15, "PublishCenter-update-2026.09.29-r8.zip", 20),
    (_U15, "DEFECT-r21-请勿分发.txt", 30, b"defect"),
]


def _verdicts15(root, days=7, ledgers="__auto__", handoff_ok="__auto__"):
    """假 root → ({`位置/文件名`: (verdict, 原因)}, 面外文件, 面内候选 rows)。

    键带位置：库内与交接位可以放同名的包（那正是要测的「可比对」形态），按名键会撞。
    """
    rows, foreign = tidy.package_candidates(root=root)
    led = tidy.package_ledgers(root=root) if ledgers == "__auto__" else ledgers
    ho = (lambda loc, newest: True) if handoff_ok == "__auto__" else handoff_ok
    out = {}
    for row, verdict, reason in tidy.stale_package_verdicts(rows, led, days, handoff_ok=ho):
        out["%s/%s" % (row["loc"], row["name"])] = (verdict, reason)
    return out, foreign, rows


_ROOT15, _MIG0 = _mk_tree15(_SP15, handoff=None)
_by15, _for15, _rows15 = _verdicts15(_ROOT15)

_chk15("包名两族各认各的：整体包 V 号 / 更新包 date-r 号（面内 8 个、两族各 4）",
       len(_rows15) == 8 and [x["family"] for x in _rows15].count("full") == 4
       and [x["family"] for x in _rows15].count("update") == 4)
_chk15("客户侧物料 `示例企业D客户机内容包-*.zip` 不进候选、只进面外报告；非 zip 一概不看（实得面外=%s）"
       % [x.name for x in _for15],
       not any("示例企业D" in x["name"] for x in _rows15) and len(_for15) == 1
       and _for15[0].name == "示例企业D客户机内容包-20260928.zip")
_chk15("r8 与 r25 比的是**数**不是字典序（字典序会把 r25 判成比 r8 旧 ⇒ 现行包被当成老包清掉）",
       tidy.package_seq("PublishCenter-update-2026.09.29-r8.zip")[1]
       < tidy.package_seq("PublishCenter-update-2026.09.29-r31.zip")[1]
       and _by15[_U15 + "/PublishCenter-update-2026.10.13-r8.zip"][0] == "stale")
_chk15("族内最大号保留（V26 / r25）＝本机最新那份交付物，账本更新也不动",
       _by15[_F15 + "/WorkbuddyWorkSpace-V26.zip"][0] == "keep-current"
       and _by15[_U15 + "/PublishCenter-update-2026.10.13-r25.zip"][0] == "keep-current")
_chk15("够新的保留（V3 才 1 天）＝当日/次日的回滚窗还在",
       _by15[_F15 + "/WorkbuddyWorkSpace-V3.zip"][0] == "keep-young")
_stale15 = sorted(k for k, v in _by15.items() if v[0] == "stale")
_chk15("三条判据同时成立才算 stale（实得 %s）" % _stale15,
       _stale15 == [_U15 + "/PublishCenter-update-2026.09.29-r31.zip",
                    _U15 + "/PublishCenter-update-2026.09.29-r8.zip",
                    _U15 + "/PublishCenter-update-2026.10.13-r8.zip",
                    _F15 + "/WorkbuddyWorkSpace-V2.zip",
                    _F15 + "/WorkbuddyWorkSpace-V25.zip"])

_led_nolead = tidy.package_ledgers(root=_ROOT15)
_led_nolead["update"] = None
_by_nolead = _verdicts15(_ROOT15, ledgers=_led_nolead)[0]
_chk15("更新包账本读不到 ⇒ 该族一个都不判（除族内最新号外全 keep-ledger），整体包那族照旧出 stale"
       " ⇒ fail-closed 只关掉出事那一族，不牵连另一族",
       not any(v[0] == "stale" for k, v in _by_nolead.items() if k.startswith(_U15))
       and all(v[0] == "keep-ledger" for k, v in _by_nolead.items()
               if k.startswith(_U15) and v[0] != "keep-current")
       and any(v[0] == "stale" for k, v in _by_nolead.items() if k.startswith(_F15)))
_by_bad = _verdicts15(_mk_tree15(_SP15, ledgers=(None, None), handoff=None)[0], handoff_ok=None)[0]
_chk15("两份账本都读不到（坏 JSON ＋ VERSION.json 缺失）⇒ 两族 0 个 stale：宁可一晚不清 4 GB",
       not any(v[0] == "stale" for v in _by_bad.values()))
_by_ahead = _verdicts15(_ROOT15, ledgers={"full": 1, "update": (0, 2026, 1, 1, 0)})[0]
_chk15("账本比所有包都旧（这些包是账本之后手工出的）⇒ 一个都不判 ⇒ 证明账本闸真在承重",
       not any(v[0] == "stale" for v in _by_ahead.values())
       and all(v[0] == "keep-ledger" for k, v in _by_ahead.items()
               if v[0] not in ("keep-current", "keep-young")))
_chk15("变体证明：把更新包那族的账本闸摘掉（换成读不到）⇒ 同一棵树少清 3 个 ⇒ 上面几条不是空跑",
       len(_stale15) - len([k for k, v in _by_nolead.items() if v[0] == "stale"]) == 3)

# 交接位落点的反推：四种读不到的形态都退 None（不许猜路径、不许写死盘符）
_h_none1 = _mk_tree15([], handoff=None, remote="nowhere/WorkbuddyWorkSpace.git")[0]
# 「缺目录」＝两级以上都查不到（只缺最末那级时，反推出的迁移根依然存在，那是合法形态）
_h_missing = _p15(_tf15.mkdtemp()) / "没有" / "这层" / "WorkbuddyWorkSpace.git"
_h_none2 = _mk_tree15([], handoff=None, remote=str(_h_missing))[0]
# 「指回库内」＝反推出的迁移根恰好是这棵树自己：config 要在**同一棵树**建好之后再改
_h_in3 = _mk_tree15([], handoff=None)[0]
(_h_in3 / "git").mkdir(parents=True, exist_ok=True)
(_h_in3 / ".git" / "config").write_text(
    '[remote "backup"]\n\turl = %s\n' % str(_h_in3 / "git" / "WorkbuddyWorkSpace.git"),
    encoding="utf-8")
_h_ok4, _h_mig4 = _mk_tree15([], handoff="auto")
_chk15("handoff_root()：remote 指不到实际存在的目录／根本没配／反推结果落在库内 ⇒ 都退 None（交接位那半不跑）",
       tidy.handoff_root(root=_h_none1) is None and tidy.handoff_root(root=_h_none2) is None
       and tidy.handoff_root(root=_h_in3) is None)
_chk15("handoff_root()：url 上溯两级得介质根、再进 workspace 得交付物根（与 mirror_assets_to_usb.ps1 同源）",
       tidy.handoff_root(root=_h_ok4) == _h_mig4.resolve())


# ---- 1106 追加：D 段介质面（`publishcenter.usbPath` 那一侧）＝只报不删 ----
# 为什么必须有这组断言：老包在盘上攒到 22 个而 D 段一个都没报过，因为扫描面只覆盖 backupPath。
# 报黄本身好写，难的是**证明它没顺手拿到删除面上去删盘**——那两条断言才是本节的价值。
_m_root = _mk_tree15([], handoff=None)[0]
_m_media = _p15(_tf15.mkdtemp(prefix="tidy15media_"))
(_m_media / "git").mkdir(parents=True, exist_ok=True)
_m_deliv = _m_media / "workspace"
(_m_deliv / "发布更新包").mkdir(parents=True, exist_ok=True)
(_m_root / ".git" / "config").write_text(
    '[remote "usb"]\n\turl = %s\n' % str(_m_media / "git" / "PublishCenter.git"), encoding="utf-8")
for _nm in ("PublishCenter-V41.zip", "PublishCenter-V39.zip"):
    (_m_deliv / _nm).write_bytes(b"z")
for _nm in ("PublishCenter-update-2026.11.05-r44.zip", "PublishCenter-update-2026.10.28-r23.zip"):
    (_m_deliv / "发布更新包" / _nm).write_bytes(b"z")


def _m_snapshot():
    return (sorted(p.name for p in _m_deliv.iterdir())
            + sorted(p.name for p in (_m_deliv / "发布更新包").iterdir()))


_m_before = _m_snapshot()
_m_buf = _io15.StringIO()
with _ctx15.redirect_stdout(_m_buf):
    _m_stat = tidy.report_media_packages(root=_m_root, ledgers={"full": 42, "update": (0, 2026, 11, 6, 21)})
_m_text = _m_buf.getvalue()
_chk15("介质面数得对：2 个整体包＋2 个更新包，四件全都老于账本现行号（42 / 2026.11.06-r21）并被逐个点名",
       _m_stat.get("present") and _m_stat["full"] == 2 and _m_stat["update"] == 2
       and _m_stat["old"] == 4 and all(
           s in _m_text for s in ("V41", "V39", "2026.11.05-r44", "2026.10.28-r23")))
_chk15("介质面报完一个字节都没少（只报不删＝盘是活目标，删除要人点头）",
       _m_snapshot() == _m_before)
_chk15("介质面**没进删除面**：package_scan_roots 里不含 usb 介质那两个根（否则 D 段每晚就在删盘）",
       str(_m_deliv) not in [str(r["path"]) for r in tidy.package_scan_roots(root=_m_root)]
       and str(_m_deliv / "发布更新包") not in [str(r["path"]) for r in tidy.package_scan_roots(root=_m_root)])
# fail-closed：介质读不到时不许把「没报」写成「盘上干净」
(_m_root / ".git" / "config").write_text('[remote "usb"]\n\turl = nowhere/x.git\n', encoding="utf-8")
_m_buf2 = _io15.StringIO()
with _ctx15.redirect_stdout(_m_buf2):
    _m_stat2 = tidy.report_media_packages(root=_m_root, ledgers={"full": 42, "update": (0, 2026, 11, 6, 21)})
_m_text2 = _m_buf2.getvalue()
_chk15("介质不在位／url 反推不到 ⇒ present=False 且打印「本轮不报」（不是「盘上没有老包」）",
       not _m_stat2["present"] and "本轮不报" in _m_text2)
# 账本读不到 ⇒ 只报个数、不判老不老（与 D 段主流程同一套 fail-closed）
(_m_root / ".git" / "config").write_text(
    '[remote "usb"]\n\turl = %s\n' % str(_m_media / "git" / "PublishCenter.git"), encoding="utf-8")
_m_buf3 = _io15.StringIO()
with _ctx15.redirect_stdout(_m_buf3):
    _m_stat3 = tidy.report_media_packages(root=_m_root, ledgers={"full": None, "update": None})
_m_text3 = _m_buf3.getvalue()
_chk15("两份账本都读不到 ⇒ 个数照报、老包判 0 个并写明「不判」（宁可不报老包，也不猜现行号）",
       _m_stat3["full"] == 2 and _m_stat3["old"] == 0 and "不判" in _m_text3)
# 年龄闸：今晚刚推上盘的包不许被报成老包——否则每晚黄一行，真攒下来的 22 个反而被噪音盖住
_m_buf4 = _io15.StringIO()
with _ctx15.redirect_stdout(_m_buf4):
    _m_stat4 = tidy.report_media_packages(root=_m_root, ledgers={"full": 42, "update": (0, 2026, 11, 6, 21)},
                                          min_days=99)
_m_text4 = _m_buf4.getvalue()
_chk15("介质面有年龄闸：同一棵树上 min_days=99 ⇒ 号老但没够龄的一个都不报（与 D 段主面同口径）",
       _m_stat4["present"] and _m_stat4["full"] == 2 and _m_stat4["old"] == 0 and "≥99" in _m_text4)


def _run15(*a, **kw):
    """跑本段并把报文收下来（报告形状本身也是被测对象，且别让打印混进逐条判定里）。"""
    buf = _io15.StringIO()
    with _ctx15.redirect_stdout(buf):
        res = tidy.clean_stale_packages(*a, **kw)
    return res, buf.getvalue()


_stat15 = {}
_zip_n15 = len([p for p in _ROOT15.rglob("*.zip")])
(r15, sz15, kept15), _txt15 = _run15(False, 7, stats=_stat15, root=_ROOT15)
_chk15("体检（apply=False）一个文件都不碰盘，但把该判的都判出来（did=%d kept=%d examined=%s）"
       % (r15, kept15, _stat15.get("examined")),
       r15 == 5 and kept15 == 3 and len([p for p in _ROOT15.rglob("*.zip")]) == _zip_n15
       and _stat15.get("examined") == 8)
_chk15("扫描面在判据之前计数：examined 含够新的那个（V3 才 1 天）——「今晚没候选」与「扫描坏了」分得开",
       _stat15.get("examined") == 8 and _by15[_F15 + "/WorkbuddyWorkSpace-V3.zip"][0] == "keep-young")
_chk15("报文逐条给出「为什么这条可以清」，且写的是**真删**（回收站的措辞已随 1014 的口径一起改掉）",
       "待真删 5 个" in _txt15 and _txt15.count("账本已出更近的包") == 5 and "回收站" not in _txt15)
_chk15("报文点名面外 zip（目录里有认不出的包＝本段自己的静默失效形态，必须看得见）",
       "面外 zip 1 个" in _txt15 and "示例企业D客户机内容包" in _txt15)
_moved15 = []


def _fake_deleter15(ps, root=None):
    _moved15.extend(ps)
    return len(ps), len(ps) * 10, ""


(r15b, _sz15b, _k15b), _t2 = _run15(True, 7, stats={}, root=_ROOT15, deleter=_fake_deleter15)
_chk15("apply 只把 stale 那 5 个交给删除器（现行包/够新的/客户侧物料一个都不在名单里）",
       r15b == 5 and len(_moved15) == 5
       and not any(("示例企业D" in str(p)) or ("V26" in str(p)) or ("V3.zip" in str(p))
                   or ("-r25.zip" in str(p)) for p in _moved15))
_chk15("apply 的报文写明「不可按名取回，退路＝重新打一次包」（没了回收站兜底，措辞必须跟着改）",
       "不可按名取回" in _t2 and "重新打一次包" in _t2)
(r15c, sz15c, _k15c), _t3 = _run15(True, 7, stats={}, root=_ROOT15,
                                   deleter=lambda ps, root=None: (0, 0, "假失败"))
_chk15("删除器报失败 ⇒ did=0、释放量不谎报，报文写明一个都没删成（本段不重试别的删法）",
       r15c == 0 and sz15c == 0 and "一个都没删成" in _t3)
(r15d, _sz15d, _k15d), _t4 = _run15(False, 0, stats={}, root=_ROOT15)
_chk15("年龄闸关掉（days=0）⇒ 整段不判、返回 (0,0,0)、一个字都不打"
       "（main 记 ran=False，连续性回放才不会被关闸的轮次污染）",
       (r15d, _sz15d, _k15d) == (0, 0, 0) and _t4.strip() == "")

# ---- 真删实测（默认删除器；tidy.ROOT 临时换成假 root，guard 才认这些路径）
_old_root15 = tidy.ROOT
tidy.ROOT = _p15(_ROOT15)
try:
    (r15e, sz15e, _k15e), _t5 = _run15(True, 7, stats={}, root=_ROOT15)
finally:
    tidy.ROOT = _old_root15
_left15 = sorted(p.name for p in _p15(_ROOT15).rglob("*") if p.is_file())
_chk15("真删实测：5 个 stale 确实从盘上没了；现行包/够新的/客户侧物料/非 zip 一个都没动（剩余=%s）"
       % _left15,
       r15e == 5 and sz15e > 0
       and set(_left15) >= {"WorkbuddyWorkSpace-V26.zip", "WorkbuddyWorkSpace-V3.zip",
                            "示例企业D客户机内容包-20260928.zip", "注意事项.docx",
                            "PublishCenter-update-2026.10.13-r25.zip", "DEFECT-r21-请勿分发.txt"}
       and not any(n in _left15 for n in ("WorkbuddyWorkSpace-V25.zip", "WorkbuddyWorkSpace-V2.zip",
                                         "PublishCenter-update-2026.09.29-r31.zip",
                                         "PublishCenter-update-2026.09.29-r8.zip",
                                         "PublishCenter-update-2026.10.13-r8.zip")))
_guard15 = _p15(_ROOT15) / "产物库" / "文档" / "WorkbuddyWorkSpace-V9.zip"
_guard15.parent.mkdir(parents=True, exist_ok=True)
_guard15.write_bytes(_zip_bytes())
_old15 = tidy.ROOT
tidy.ROOT = _p15(_ROOT15)
_gbuf = _io15.StringIO()
try:
    with _ctx15.redirect_stdout(_gbuf):
        _n15g, _s15g, _note15g = tidy.delete_package_paths([_guard15], root=_ROOT15)
finally:
    tidy.ROOT = _old15
_chk15("库内但受保护面（产物库）里的同名包 ⇒ guard 拒删、文件仍在、报文点名（真删也没有绕过 guard 的路）",
       _n15g == 0 and _guard15.exists() and "拒绝" in _gbuf.getvalue())
_out15 = _p15(_tf15.mkdtemp(prefix="tidy15_out_")) / "WorkbuddyWorkSpace-V1.zip"
_out15.write_bytes(_zip_bytes())
_old15b = tidy.ROOT
tidy.ROOT = _p15(_ROOT15)
try:
    _n15o, _s15o, _note15o = tidy.delete_package_paths([_out15], root=_ROOT15)
finally:
    tidy.ROOT = _old15b
_chk15("库外但不是交接位（反推不到）的同名包 ⇒ 一个都不删，说明里点名（防「顺手删了别的目录」）",
       _n15o == 0 and _out15.exists() and ("交接位" in _note15o or "拒删" in _note15o))
_b15src = _ins15.getsource(tidy.delete_package_paths)
_chk15("源码钉：库外那条支路必须同时校验「名字匹配两族包名」与「在迁移根之下」（relative_to），缺一不删",
       "package_seq(" in _b15src and "relative_to(" in _b15src and "handoff_root(" in _b15src)
_chk15("源码钉：全仓不再有回收站那套（1014 用户改口径）——SHFileOperation/FOF_ALLOWUNDO 都不该出现",
       "SHFileOperation" not in _SRC15 and "FOF_ALLOWUNDO" not in _SRC15)

# ---- 交接位那道「新包先到位并复验」的闸（0929 的顺序）
_H_SP = [
    ("@", "WorkbuddyWorkSpace-V24.zip", 20),        # 交接位上的老包
    ("@", "WorkbuddyWorkSpace-V25.zip", 3),         # 交接位上的新包（该位最新号＝本身保留）
    (_F15, "WorkbuddyWorkSpace-V25.zip", 3),        # 库内同名件＝可比对的一侧
    (_F15, "WorkbuddyWorkSpace-V20.zip", 20),       # 库内老包：正常走三闸
    ("@/发布更新包", "PublishCenter-update-2026.09.29-r8.zip", 20),
    ("@/发布更新包", "PublishCenter-update-2026.10.13-r25.zip", 3),
]
_H_ROOT, _H_MIG = _mk_tree15(_H_SP, ledgers=("25", "2026.10.13-r25"), handoff="auto")
_MIG15, _MIGU15 = "交接位·迁移根", "交接位·发布更新包"   # =package_scan_roots() 给的标签，夹具里的 "@" 只是简写
_h_none, _hf_none, _h_rows = _verdicts15(_H_ROOT, handoff_ok=None)
_chk15("扫描根含交接位：库内与库外的包都进面（实得位置=%s）" % sorted({r["loc"] for r in _h_rows}),
       len(_h_rows) == 6 and len({r["loc"] for r in _h_rows}) == 3
       and any(not r.get("in_ws") for r in _h_rows))
_chk15("调用方没接复验判定（handoff_ok=None）⇒ 库外那几份一个都不判（keep-handoff），库内照旧出 stale",
       _h_none["%s/WorkbuddyWorkSpace-V24.zip" % _MIG15][0] == "keep-handoff"
       and _h_none["%s/PublishCenter-update-2026.09.29-r8.zip" % _MIGU15][0] == "keep-handoff"
       and _h_none[_F15 + "/WorkbuddyWorkSpace-V20.zip"][0] == "stale")
_h_ok = _verdicts15(_H_ROOT, handoff_ok=lambda loc, newest: True)[0]
_chk15("接上「同位新包已到位并复验」⇒ 交接位上的老包进 stale，而该位的最新号仍保留",
       _h_ok["%s/WorkbuddyWorkSpace-V24.zip" % _MIG15][0] == "stale"
       and _h_ok["%s/PublishCenter-update-2026.09.29-r8.zip" % _MIGU15][0] == "stale"
       and _h_ok["%s/WorkbuddyWorkSpace-V25.zip" % _MIG15][0] == "keep-current")
_h_v25 = [r for r in _h_rows if not r.get("in_ws") and r["name"] == "WorkbuddyWorkSpace-V25.zip"][0]
_chk15("复验：库内有同名件 ⇒ 尺寸相同＋md5 相同才过；md5 不一致 ⇒ 不过（不靠「大概是同一份」）",
       tidy.handoff_newpkg_ok(_h_rows, _h_v25, md5=lambda p: "same") is True
       and tidy.handoff_newpkg_ok(_h_rows, _h_v25, md5=lambda p: str(p)) is False)
_sz_twin = [r for r in _h_rows if r.get("in_ws") and r["name"] == "WorkbuddyWorkSpace-V25.zip"][0]
_sz_twin["size"] += 1
_chk15("复验：尺寸就不同 ⇒ 连 md5 都不必算，直接不过（半截拷贝先在这里露出来）",
       tidy.handoff_newpkg_ok(_h_rows, _h_v25, md5=lambda p: "same") is False)
_sz_twin["size"] -= 1
_only_old_root, _ = _mk_tree15([("@", "WorkbuddyWorkSpace-V24.zip", 20),
                                (_F15, "WorkbuddyWorkSpace-V25.zip", 3)],
                               ledgers=("25", None), handoff="auto")
_by_only = _verdicts15(_only_old_root, handoff_ok=lambda loc, newest: False)[0]
_chk15("交接位上只有老包（新包还没拷过去）⇒ 不删：「同位最新号」按位置算，不被库里那份新号顶着删",
       _by_only["%s/WorkbuddyWorkSpace-V24.zip" % _MIG15][0] == "keep-handoff")
# 库里已无同名件的那一支：退一步做 zip 结构自检（半截文件必须不过）
_nt_root, _nt_mig = _mk_tree15([("@", "WorkbuddyWorkSpace-V24.zip", 20),
                                ("@", "WorkbuddyWorkSpace-V25.zip", 3)],
                               ledgers=("25", None), handoff="auto")
_nt_rows, _nt_f = tidy.package_candidates(root=_nt_root)
_nt_new = [r for r in _nt_rows if r["name"] == "WorkbuddyWorkSpace-V25.zip"][0]
_chk15("库内已无同名件 ⇒ 走 zip 结构自检：合法 zip 过（handoff_newpkg_ok 也认这条）",
       tidy.zip_structurally_ok(_nt_new["path"]) is True
       and tidy.handoff_newpkg_ok(_nt_rows, _nt_new) is True)
_trunc = _nt_mig / "WorkbuddyWorkSpace-V26.zip"
_trunc.write_bytes(_zip_bytes()[:12])
_chk15("结构自检能红：把一份 zip 截断 ⇒ 判不过（这一支不许「什么都不比」）",
       tidy.zip_structurally_ok(_trunc) is False)
_trunc.unlink()

# ---- 撤销第②项的凭据（那条是我读错日志行，1014 取证推翻）
_scr_names = tidy.documented_script_names()
_chk15("真盘取证：真点名面里 `_tidy_` 前缀 0 个 ⇒ 「当晚探针被文档罩成永久免搬」这条缺陷不存在",
       not [n for n in _scr_names if n.startswith("_tidy_")])
_chk15("撤销干净：为那条写的 SELF_SCRATCH_RE 与两条点名面的过滤都不复存在（没证据的放宽不留）",
       not hasattr(tidy, "SELF_SCRATCH_RE")
       and "SELF_SCRATCH_RE" not in _SRC15)
_src_ar = _ins15.getsource(tidy.archive_stale_scripts)
_chk15("源码钉：「被点名所以本晚不搬」只报计数、且排在已归档样本之后（1013 就是把样本行读成了名单）",
       _src_ar.index("for p in sorted(moved") < _src_ar.index('另有 {kept} 个够龄脚本')
       and '保留 {kept} 个被规则文档/skill 点名的（不按年龄搬）' not in _src_ar)

# ---- 第③项：guard 结构性拒删的逐条 ⛔ 折叠成分组一行
_buf15 = _io15.StringIO()
with _ctx15.redirect_stdout(_buf15):
    _res15 = tidy.purge_archive(False, tidy.PURGE_DAYS, stats={})
_rep15 = _buf15.getvalue()
_chk15("purge_archive 返回四元组 (清, 字节, 引用保护, 结构性拒删)——真盘 dry-run 实得 %s"
       % (_res15,), isinstance(_res15, tuple) and len(_res15) == 4)
_chk15("真盘：guard 结构性拒删不再逐条打（`⛔ 受保护…` 那种行 0 次），只出**一行**分组计数",
       _res15[3] == 0 or ("⛔ 结构性保护拒删" in _rep15 and "⛔ 受保护" not in _rep15))
_m15 = _re15.search(r"结构性保护拒删 (\d+) 条", _rep15)
_chk15("数字口径：返回的第 4 个值＝**条数**而不是分组数（1014 第一版误返回 len(blocked)＝组数，报告里 21 条被打成 2 个）",
       _res15[3] == 0 or (_m15 and int(_m15.group(1)) == _res15[3]))
_chk15("折叠只动打印、不丢计数：台账 gated＝引用保护＋结构性拒删（main 那一处已改，源码钉）",
       '"gated": arch_prot + arch_guard_blocked' in _SRC15)
print("   （真盘 dry-run：_archive 可清 %d 个 / 引用保护 %d 个 / 结构性拒删 %d 个）"
      % (_res15[0], _res15[2], _res15[3]))

# ---- 接线与真盘双向
_chk15("SEG_DEFS 里有 pkg 这一格（静默失效探测器覆盖新段的前提）",
       any(k == "pkg" for k, _lab in tidy.SEG_DEFS))
_chk15("main 接线：--package-days、本段实得进台账 segs、examined 逐段传、deleter 走缺省（漏一处＝探测白做）",
       "--package-days" in _SRC15 and '"pkg"' in _SRC15
       and 'stats=seg_st["pkg"]' in _SRC15 and "deleter=None" in _SRC15)
_chk15("规则引用：实现处写明正本在 规范/发布打包与迁移.md（同一件事只允许一处正文）",
       "发布打包与迁移" in _SRC15)
_chk15("交接位落点不写死盘符：源码里只许出现 publishcenter.backupPath 反推，不许出现 usb_rescue 这类字面量",
       "usb_rescue" not in _SRC15 and "backup" in _SRC15)

_ver_real = _verdicts15(tidy.ROOT)
_cur_file = tidy.ROOT / "publish-pipeline" / "VERSION.json"
_cur_ver = json.loads(_cur_file.read_text(encoding="utf-8")).get("version") if _cur_file.is_file() else None
_real_stale = sorted(k for k, v in _ver_real[0].items() if v[0] == "stale")
_chk15("真盘：现行包 PublishCenter-update-%s.zip 不在 stale 名单里" % _cur_ver,
       _cur_ver is None or (_U15 + "/PublishCenter-update-%s.zip" % _cur_ver) not in _real_stale)
_chk15("真盘：面内候选里没有客户侧物料（示例企业D / ops-share 这类名字一个都不许出现）",
       not any(("示例企业D" in k) or ("ops-share" in k) for k in _ver_real[0]))
_chk15("真盘：面已含交接位（publishcenter.backupPath 反推得到 ⇒ 库外那些包也进扫描面）",
       any(not r.get("in_ws") for r in _ver_real[2]))
_chk15("真盘：examined ≥ 候选 ≥ stale 的包含关系成立",
       len(_ver_real[2]) >= len(_ver_real[0]) >= len(_real_stale))
print("   （真盘本轮：面内 %d 个包＝库内 %d ＋ 交接位 %d；stale %d 个 %s；面外 zip %d 个）"
      % (len(_ver_real[2]), len([r for r in _ver_real[2] if r.get("in_ws")]),
         len([r for r in _ver_real[2] if not r.get("in_ws")]), len(_real_stale),
         tidy.fmt(sum(x["size"] for x in _ver_real[2] if x["name"] in
                      [k.split("/")[-1] for k in _real_stale])), len(_ver_real[1])))
print("")
if fails15:
    print("❌ D 段断言未通过 %d 项:" % len(fails15))
    for f in fails15:
        print("  - " + f)
    sys.exit(1)

print("")
if fails:
    print("❌ 未通过 %d 项:" % len(fails))
    for f in fails:
        print("  - " + f)
    sys.exit(1)
print("✅ 全部通过（guard 保护边界未被改坏）")
