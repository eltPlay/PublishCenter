#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""工作空间每日瘦身整理。

默认 dry-run（只体检不删）。真正清理要显式加 --apply：

    runtime\\python\\python.exe publish-pipeline\\scripts\\tidy_workspace.py            # 体检
    runtime\\python\\python.exe publish-pipeline\\scripts\\tidy_workspace.py --apply    # 执行
    ... --apply --archive-scripts-days 7      # 另把 临时文件/ 下 ≥7 天未动、且未被规则文档点名的脚本归档
    ... --apply --only-a                      # 只跑 A 段（A 段被跳过后的重试用，避免重扫 B/C）
    ... --apply --preview-days 1 --keep-days 3  # 分段保留期：B 段（可再生的渲染中间物）默认 2 天
    ... --apply --sw-days 3                   # Service Worker/CacheStorage 的内容保留期（默认 3 天）
    ... --apply --clean-longrun               # 显式清长跑实例（>3 小时未回收）的缓存；缺省只报黄、不动它

清理分级（配合每天半夜 0 点（00:00）的定时任务；规则同步写在 AGENTS.md「工作空间每日瘦身整理」节）：

  A 浏览器缓存    publish-pipeline/profiles/** 下 Chrome 本地缓存目录，删了自建、不涉登录态
  A2 SW 缓存      profiles/**/Default/Service Worker/CacheStorage 下**超过保留期**的内容
                  （按 --sw-days，默认 3 天；只清 CacheStorage 的内容，Service Worker 本体不动）
  B 可再生中间物  临时文件/ 下 _pdf*/_pv/_preview*/_t1*/__pycache__，及 产物库/文档/_preview
                  （按 --preview-days，默认 2 天；它们全程可再生，比 C 段可以更短）
  C 一次性临时物  临时文件/ 与 out/ 下截图、日志（按 --keep-days，默认 3 天）

⚠ Chrome 的组件与模型缓存（component_crx_cache / SODA* / endtoendmodel 等）**不清**
  ——用户 0911 明确要求：它们删了 Chrome 会重新联网下载，留着。
  （0917 补的 BrowserMetrics / Sessions 不在这一列：它们不触发重新下载，删了无副作用。）

安全闸只认「真的在动我们这套 profile」的占用，且**精确到 (企业, 平台)**：chrome 进程的
--user-data-dir 落在 profiles 下、未过期的发布锁、15 分钟内的 .publishing 心跳（TTL 与 driver/idle-close 同口径）。
命中的那几个平台让路，其余平台照清（不搞一票否决）。
0920 曾定：同一个 chrome 实例连续占用超过 3 小时就不再让路（`HOLD_YIELD_MAX_MIN`）。
⚠ **1208 用户改判（硬线）**：长跑实例（>3 小时仍占着 profile）**默认只报黄、不动它的缓存** ——
  没被 idle-close 回收的残留窗口，清缓存既可能打断它、也清不干净；确实要清必须显式加
  `--clean-longrun`（`--force` 也属显式覆盖，照旧危险）。真在发布的仍由「未过期的发布锁 /
  1 小时内的 `.publishing` 心跳」兜住（那两条不受时长限制）。
⚠ **1009 补：不让路 ≠ 不探测** —— 这批长跑实例仍进「疑似残留实例」那台探测器（`busy_info()` 的第
  5 个返回值 `longrun`，报告里打「疑似残留实例（长跑未让路）」一行）；**只报告、不代关**。
⚠ 两条都不许退：①不能用「有任意 chrome 进程 / 任意 CDP 端口在监听」粗判——GEO 官网那个 9222
  headless 实例用的是 .workbuddy/chrome-profile-geo，与我们无关，粗判会让 A 段永不执行（0913 实测）；
  ②不能一个实例在跑就全跳过——0912/0913 两晚视频号正在发布，269 个缓存目录一个没清、整晚颗粒无收。

永不触碰：profiles 里的 Cookie/Local Storage、auth-state/、progress.json、input/、
          产物库正式产物、企业配图/、各知识库、_archive/（其回收区清空需用户确认）。
"""

import argparse
import datetime as dt
import hashlib                   # 1014：交接位那道「新包先复验」要比 md5
import json
import zipfile                   # 1014：库里没同名原件可比时，退一步做 zip 结构自检（读目录、不解压）
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request              # 0928：残留实例告警要读实例的 /json/list，把「停在哪一页」带出来
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[2]
TMP = ROOT / "临时文件"
PIPELINE = ROOT / "publish-pipeline"
PROFILES = PIPELINE / "profiles"
OUT = PIPELINE / "out"
PREVIEW = ROOT / "产物库" / "文档" / "_preview"
STATE = TMP / ".tidy_state.json"

# ---------------------------------------------------------------- 清理规则

# A 纯本地缓存：只存已下载资源，删除不触发重新下载。
# ⚠ 组件与模型缓存（component_crx_cache / SODA* / endtoendmodel 等）**不在这一类**，另见
#   `COMPONENT_CACHE_DIRS`：原来按 0911 用户要求「不清」（删了会联网重下），**1014 用户推翻**——
#   实测示例企业B/weibo 一个 profile 就 595 MB（≈全盘 13%），改为照清，代价是下次用到时重下。
#   仍分两类的原因：报告与保留期口径要能分开验证；而 `Safe Browsing`/`WidevineCdm`/语音模型
#   这类**不进任何清理名单**（动到安全组件与 CDM 驱动，收益不抵风险）。
CACHE_DIRS = {
    "Cache", "Cache_Data", "Code Cache", "GPUCache", "ShaderCache",
    "GrShaderCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache",
    "Media Cache", "Application Cache", "Crashpad",
    # 0917 补两项（原先只在报告里看着、每晚白涨）：BrowserMetrics=UMA 指标、Sessions=标签页
    # 会话恢复数据，都是 Chrome 自建的纯本地物，删了不触发重新下载、不涉登录态。
    # ⚠ 上一条禁令只针对「删了要联网重下」的组件与模型缓存，这两项不属于那类。
    "BrowserMetrics", "Sessions",
}

# A 类之二：组件与模型缓存。删了**会**触发 Chrome 重新联网下载（这就是 0911 当初不清的理由，1014 用户点头改判）。
#   ⚠ 名单只收「可再下载的内容缓存」；`Safe Browsing`、`WidevineCdm`、`voice_match`、`diarization`
#     一律不收——安全组件数据库与 CDM/语音模型，断言在 test_tidy_guard.py 第 3 节。
COMPONENT_CACHE_DIRS = {
    "component_crx_cache", "SODA", "SODALanguagePacks", "SODAFiles", "SODAModels",
    "endtoendmodel", "optimization_guide_model_store", "WholeStateModelList",
}

# A2 段：Service Worker 的 CacheStorage。
# 0917 实测 5 个 CacheStorage 共 241.7 MB（示例企业B百家号 113.6 / 示例企业A百家号 70.2 /
# 示例企业A头条 36.6 / 示例企业B头条 21.3），是唯一还没碰的大块可再生产物，按现在强度只会继续涨。
# ⚠ 只清 CacheStorage 里的**内容**，绝不动 `Service Worker` 目录本体
#   ——那里还有站点 SW 注册信息与 ScriptCache，删了等于注销站点 SW。
# ⚠ CacheStorage 不得进 CACHE_DIRS：进了就会按 A 段「整目录清空」走，绕过 --sw-days 保留期。
SW_CACHE_DIR = "CacheStorage"
SW_PARENT_PREFIX = "Service Worker"

# B 可再生渲染中间物（按目录名匹配）
# ⚠ 1009 扩面把「去哪儿找同名目录」放宽了，这条**判据一字未动**：放宽判据＝放宽删除面，
#   那是另一回事，须用户点名（有断言钉住 pattern 不许改）。
REGEN_DIR_RE = re.compile(r"^(_pdf\d*|_pv|_preview.*|_t\d+|__pycache__)$")

# 1009 扩面：B 段的扫描根原先只有 `临时文件/` ＋ `产物库/**/_preview*`，仓库他处的 `__pycache__`
#   永远进不了候选 ⇒「B 段连续 N 晚既没够龄候选、也没清到东西」长期空响、③「扫描面变窄」又因
#   基线够不到 `SEG_SURFACE_MIN_BASE` 而休眠。下面这份名单是**扩面的边界**，按**部件名**判定
#   （路径里任何一段命中就把整棵剪掉，所以嵌套的 `publish-pipeline/profiles`、`产物库/**/runtime`
#   同样剪——与 `guard()` 判 PROTECTED_PARTS 的方式一致）。
#   ⚠ `.agents` 是**整目录 junction**，指向 `.workbuddy\skills`（AGENTS.md 的 skill 两层正本约定）。
#     1009 本机只读探针实测：`os.path.islink('.agents\\skills')` = **False**、
#     `os.lstat().st_reparse_tag` = 0xA0000003（IO_REPARSE_TAG_MOUNT_POINT）、
#     `st_file_attributes` = 1040（REPARSE_POINT|DIRECTORY），而 `os.walk(followlinks=False)`
#     **照样从 ROOT 钻进去**，产出 `.agents/**` 22 个目录 / 59 个文件＝`.workbuddy/skills` 本体的
#     同一份东西 ⇒ 不排除它＝同一份文件双计 `examined` ＋ 对第二次 unlink 报错。
#     （1007 那句「全仓 5 处 / 62 个文件」正是把 `.agents` 与 `.workbuddy` 各数一遍的结果，
#       去重实为 4 处 / 58 个——见 `产物库/文档/工作空间瘦身-20261007.md`。）
#   ⚠ `产物库` 与 `临时文件` 进名单是**防双计**（这两棵各有专属扫描路径），不是放过它们。
#   ⚠ `out` 刻意**不**进名单：B 段只删同名目录里的文件，碰不到 `out/*.json` 账本；要看住账本的是
#     `guard()` 的 `PROTECTED_NAMES`（report.json / progress.json），那儿已有断言钉住。
REGEN_EXCLUDE_PARTS = frozenset({
    ".git", "node_modules", "runtime", "chrome-win64", "_archive", ".agents",
    "profiles", "企业配图", "导出整体包", "产物库", "知识库", "临时文件",
    "auth-state", "input", "libreoffice", "python", "node",
})

# C 临时文件/ 下按扩展名清理（仅当超过保留天数）；.py/.js/.bat 类一律不删
TRASH_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".log", ".tmp"}

# 「源资料外泄」探测（0922 新增，**只报告不删**）。
# 为什么要有：`临时文件/` 同时踩两个坑 —— ①`make_full_package.py` 明确排除它
# （第 23、292 行）⇒ 放这里的文件**不随整体包分发**，换机/重装即丢；②C 段只按
# `TRASH_EXTS` 清理 ⇒ 客户给的 PDF/Office 原件**既没有备份、又只靠扩展名侥幸不被删**。
# 0921 实例：示例企业D客户资料在全仓的**唯一副本**（23,494,543 B 的 PDF）就躺在这里，
# 同目录 17 个渲染 PNG 因为在 TRASH_EXTS 里、约 3 天后就会被 C 段自动清掉。
# ⚠ 本名单不得与 TRASH_EXTS 重叠（重叠＝把客户原件交给按扩展名的自动清理），
#   也不得与 SCRIPT_EXTS 重叠；两条都有断言钉住（test_tidy_guard.py 第 9 节）。
SOURCE_DOC_EXTS = {".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx"}
# ≥此体积才逐条点名打 ⚠；小体积的只出一行汇总。分两档是因为本脚本自己的口径＝
# 「探测器的价值在变化与首次出现，不在每晚复读」——0922 实测盘上有 4 个小体积源资料
# （runtime_trim_test/baseline.pdf 等验证残留），天天逐条报会变成谁都懒得看的告警洪水。
SOURCE_DOC_WARN_BYTES = 5 * 1024 * 1024


# 1009（review M2）：`os.walk` 的缺省是 `onerror=None` —— 读不到／被拒的子树**无声消失**，
# 而 `examined`（F5 ③「扫描面归零/骤降」的输入）正是按走出来的目录算的 ⇒ 本仓老教训
# 「少一个扫描面＝静默失效」在这里的形态是「今晚少看见几个」，报告上分辨不出来。
# 凡是产 `examined` 的扫描路径（`clean_regen_dirs`／`clean_loose_temp`／`archive_script_candidates`
# ／`purge_archive`／`temp_purge_candidates`，以及 B 段借用的两个查找函数
# `find_preview_dirs`／`regen_extra_candidates`）里每一个 `os.walk(...)` 都挂 `onerror=note_walk_error`：
# 钩子**只计数**（不参与任何删除判据、不改 `examined` 的语义），main 在计数非零时单打一行 ⚠。
# ⚠ 计数不许折进正常输出；断言＝`test_tidy_guard.py` 第 14 节（AST 逐处核 onerror＋
#   「摘掉一处必须报红」的变体证明＋零计数不打字的行为断言）。1009 实测本机四个扫描根 0 棵。
WALK_ERROR_SAMPLE_MAX = 3
WALK_ERRORS = {"count": 0, "sample": []}


def reset_walk_errors():
    """每轮开头清零：计数是「本轮」的属性而不是进程的（同一进程里先跑过探针会留残值）。"""
    WALK_ERRORS["count"] = 0
    WALK_ERRORS["sample"] = []


def note_walk_error(err):
    """`os.walk(..., onerror=note_walk_error)`：记一笔被跳过的子树（样本只留前几条，别刷爆日志）。"""
    WALK_ERRORS["count"] += 1
    if len(WALK_ERRORS["sample"]) < WALK_ERROR_SAMPLE_MAX:
        WALK_ERRORS["sample"].append(str(err))


def walk_error_warning():
    """计数非零才给行；零计数返回 None ⇒ 报告里一个字都不加（探测器的价值在变化，不在每晚复读）。"""
    if not WALK_ERRORS["count"]:
        return None
    return ("\n⚠ 告警：本轮 os.walk 有 %d 棵子树读不到／被拒（例：%s）—— 少一个扫描面＝静默失效："
            "上面的 examined／候选数都少算了这一片，先查权限或路径，再信这张表"
            % (WALK_ERRORS["count"], "、".join(WALK_ERRORS["sample"])))


def find_preview_dirs(root=None):
    """产物库 下所有 `_preview*` 缓存目录（**含嵌套层**）。

    0916 修正：原先只认写死的 `产物库/文档/_preview` 一个路径，而真实的预览缓存嵌在
    `产物库/文档/示例企业B/_批次/新闻媒体图文2000篇/_preview`（实测 36 文件 / 102.2 MB）——
    `REGEN_DIR_RE` 认得出 `_preview*`，但它只作用于「被扫目录的直接子项」，
    嵌套层够不到，于是那 102 MB 每晚都清不掉（B 段看起来「没有可清的」）。
    命中的目录不再往下走：整棵 `_preview` 就是一个缓存单位。

    1009 加 `root`（工作空间根，缺省 `ROOT`）：`clean_regen_dirs(root_override=…)` 与回归测试
    要在合成树上跑同一份判据，别在这里出现第二份「什么算预览目录」的写法。
    """
    base = Path(root or ROOT) / "产物库"
    out = []
    if not base.is_dir():
        return out
    for dirpath, dirnames, _files in os.walk(base, onerror=note_walk_error):
        keep = []
        for d in dirnames:
            if REGEN_DIR_RE.match(d):
                out.append(Path(dirpath) / d)
            else:
                keep.append(d)
        dirnames[:] = keep
    return out


def extra_profile_roots():
    """工作空间内、`publish-pipeline\\profiles` 之外的 chrome profile 目录。

    0916 实测：`临时文件\\bjh-prof`（152.7 MB）+ `cdp-prof`（64.2 MB）是 0914 的探测残留，
    里面的 `Cache/Code Cache` 同样是纯本地缓存，但 A 段原先只扫 `PROFILES`，
    这 217 MB 永远清不到。识别特征＝目录下存在 `Default` 子目录（Chrome profile 的固定结构），
    比「目录名像 profile」可靠，也不会误伤普通数据目录。
    0917：这两个残留已整目录归档到 `_archive\\tidy-20260917\\temp-chrome-profiles\\`
    （搬不是删，`_归档说明.md` 有全文），本函数保留——以后再出现同类临时 profile 仍会被自动覆盖。
    """
    out = []
    for parent in (TMP, ROOT):
        try:
            children = sorted(parent.iterdir())
        except OSError:
            continue
        for d in children:
            if not d.is_dir() or d.name in PROTECTED_PARTS:
                continue
            try:
                if d.resolve() == PROFILES.resolve():
                    continue
            except OSError:
                continue
            if (d / "Default").is_dir():
                out.append(d)
    return out

# publish-pipeline 根目录的调试残留（超过保留天数才归档到 _archive/）
JUNK_FILE_RES = [
    re.compile(r"\.tmp\.js$"),                      # 补丁/探测临时脚本
    re.compile(r"^_diag_.*\.js$"),                  # 一次性诊断脚本
    re.compile(r"\.(innerText|outerHTML|textContent)$"),  # 手滑重定向产物
    re.compile(r"^[^0-9A-Za-z\u4e00-\u9fff]+"),     # 名字以符号开头（shell 重定向事故）
]
# ⚠ 本集合只在 archive_pipeline_junk() 里用，且与 JUNK_FILE_RES 是**取与**关系（不命中那四条正则
#   的文件本来就不会被归档）——它的作用是「哪天 JUNK_FILE_RES 被写宽了，这些活文件仍不会被扫走」的
#   防呆名单，**不是通用的保护清单**。0922 复核：publish-pipeline 根下的活文件（stop-auth-manager.bat、
#   example_b-batch-ledger.json、daily-run-log.json、skip-days.json、full-package-versions.json、
#   progress.backup-before-fix-0917.json）逐一比对四条正则**全部不命中**，故未列入（列了也只是噪音）。
# 0917: generate.js（素材包）已删，从本集合移除（此前留着一条指向不存在文件的名单）。
KEEP_PIPELINE_FILES = {"progress.json", "config.json", "index.js",
                       "package.json", "package-lock.json", "README.md", "VERSION.json",
                       "start-auth-manager.bat"}

# 根目录合法 JSON（AGENTS.md 白名单；白名单外的新 JSON 只报告不删）
ROOT_JSON_WHITELIST = {"company_config.json", "cookies.json", "cookies_playwright.json",
                       "enterprises.json", "website_config.json", "website_progress.json",
                       "package.json", "package-lock.json"}

BIG_FILE_MB = 100  # 临时文件/ 下超过此体积的文件只报告，交人工决定
ARCHIVE = ROOT / "_archive"

# 发布锁判残阈值：必须与 lib/publock.js 的 TTL_MS / HEARTBEAT_MS 保持一致，
# 否则会出现「publock 认为锁已可接管、瘦身脚本却还在让路」的分歧
LOCK_TTL_MS = 30 * 60 * 1000
LOCK_HEARTBEAT_MS = 60 * 1000
# .publishing 心跳有效期：与 lib/driver.js 的 PUBLISH_HEARTBEAT_TTL_MS（= lib/idle-close.js 的
# HEARTBEAT_TTL_MS）保持一致。⚠ 0918 实测：这里原写死 1 小时、比那两处宽 4 倍 —— 进程被强杀留下的
# 残心跳会让 A 段白白让路到 45 分钟以后（回收器 15 分钟就放行了）。三处必须同口径。
HEARTBEAT_TTL_MS = 15 * 60 * 1000

# 0920 用户定：同一个 chrome 实例**连续占用超过 3 小时就不再让路**（`busy_info` 的 chrome 分支）。
# 为什么需要：让路判据原本只看「有没有进程占着」、不看占多久。实测有实例连挂 30 小时
# （idleCloseMin=30 没能回收它），A 段因此连续 4 晚整段让路、一个目录都没清；
# 而白天没实例占用时同一套判据一口气能清 178.5 MB —— 说明卡住的是「长跑实例」不是判据本身。
# ⚠ **只对「chrome 实例占用」这一路生效**：未过期的发布锁、15 分钟内的 .publishing 心跳
#   依然照常让路 —— 那两条是「真在发布」的硬证据（夜间人工补发就靠它们兜底），不许被时长盖掉。
HOLD_YIELD_MAX_MIN = 180

# 0928 用户定：③类「疑似残留实例」不再只认残锁 —— 无未过期锁 ＋ 无 15 分钟内心跳 ＋ 进程
# 已连续占用超过下面这个时长 ⇒ 也点名（**只报告，绝不据此放行清理**，让路仍由 busy_info 定）。
# 原判据「没残锁就不报」是有意保守的，但它漏掉的正是 0927 那种形态：一次性修复脚本留下一个
# 后台表单页、没有管线锁（只有 Chrome 自带的 0 字节 Profile.lock），于是每晚被让路、③却一个字
# 不响，靠②「连续 ≥3 晚被让路」间接暴露。120 分钟＝比心跳窗口(15 分)宽、比让路上限(180 分)严，
# 卡在这个区间里的「有人正在发布」需要人工补发的场景由未过期锁兜住。
RESIDUAL_HOLD_MIN = 120

# 页面 URL 里出现这些特征 ⇒ 在告警里标注「像后台表单/编辑页」，帮一眼判断该不该关。
# ⚠ 只是**标注**，不是判据：命中与否都照样按上面三条件点名，避免名单漏一处就静默失效。
BACKEND_FORM_HINTS = ("product_add", "news_add", "appmsg", "draft", "editor", "edit",
                      "manage", "article", "creator", "post", "content", "home/product")

# 脚本类扩展名：只作为 --archive-scripts-days 的归档候选（归档不是删，见该函数）
SCRIPT_EXTS = {".py", ".js", ".ps1", ".bat"}

# 「被规则文档点名」的脚本名正则。⚠ 末尾的负向断言不能去：
# 少了它 `VERSION.json` 会被切成 `VERSION.js`、`progress.json` 会被切成 `progress.js`，
# 白名单里就混进一堆不存在的名字（0917 实测：不加这条会多出 53 个假名字）。
DOC_NAME_RE = re.compile(r"[\w\-\.]+\.(?:py|js|ps1|bat)(?![0-9A-Za-z])", re.UNICODE)
_doc_names_cache = None

# 每轮一行运行历史，供「A 段连续 N 晚没清到东西」的显式告警用
# （0912/0913 两晚 A 段静默失效、日志只写「跳过」、退出码 0，是靠人工对账才发现的）
HISTORY = TMP / ".tidy_history.jsonl"
A_SKIP_WARN_NIGHTS = 2
# 单个 (企业, 平台) 连续几晚被让路就告警。比 A_SKIP_WARN_NIGHTS 松一晚：
# 整段没清到是「今晚什么都没做」，单平台被让路至少还有别的平台在清。
A_HELD_WARN_NIGHTS = 3

# 0920 补（F5）：B / C / 脚本归档 / 7 天保留 四段过去**没有**任何探测器，判据哑了报告
# 同样只显示「0 个」，与「真的没有」无法区分（就是 A 段 0912/0913 那两晚的病，只是没被发现）。
# ①「有候选却一个没动」＝够 N 个才报：1~3 个被保护是正常的（判据宁滥勿缺），
#   一整批都被挡住才是「闸写宽了」，值得点名。
SEG_BLOCK_MIN_CAND = 20
# ②「连续 N 晚既没候选也没干活」＝扫描面（目录/正则/扩展名）整体失效。
#   为什么是 7 晚：这四段的输入都是**工作空间日常产出**（截图/日志/脚本/归档件），
#   每晚都有新文件跨过保留阈值 ⇒ 连着 7 晚一个候选都没有，正常情况下不可能。
#   注意口径：安静夜（本轮没候选）本身不算异常，必须连着 N 晚才算（同 A 段防误报口径）。
SEG_IDLE_WARN_NIGHTS = 7
# ③「扫描面变窄」（0920 晚补）＝本轮**看得见的条目数**归零或骤降 ⇒ 多半是判据自己写窄了
#   （目录名/正则/扩展名改错、扫描根被改名或搬走、walk 被 skip 列表整段吃掉），
#   而不是「盘上真的没有」。前两层都要攒够候选或攒够晚数才响，这一层**当晚就响**：
#   判据哑掉的第一晚就该知道，别等 7 晚。
#   基线＝最近 SEG_SURFACE_BASE_NIGHTS 晚（只算该段真跑过的晚）里最多的一晚；
#   ⚠ 基线 < SEG_SURFACE_MIN_BASE 时不判：这段本来就零星（一晚就几个），比例没有意义，
#     硬判会把「本来就没东西」天天报成「扫描面失效」——又是告警洪水的反面。
SEG_SURFACE_BASE_NIGHTS = 7
SEG_SURFACE_MIN_BASE = 50
SEG_SURFACE_DROP_RATIO = 0.2
# 四段定义：台账键 → 展示名。台账键同时是 `segs` 字典的键（别只改一处）。
SEG_DEFS = (
    ("b",       "B · 可再生渲染中间物"),
    ("c",       "C · 一次性临时物（截图/日志）"),
    ("scripts", "脚本归档（临时文件/ 下够龄脚本）"),
    ("archive", "7 天保留 · _archive/"),
    ("temp",    "7 天保留 · 临时文件/"),
    # 1013 新增 D 段。必须占一格：三层探测器（blocked/idle/扫描面）遍历的就是这份名单，
    # 不进名单的段判据哑了只表现为「今晚 0 个」——那正是 0920 查出来的那一类失效。
    ("pkg",     "D · 交付包留新清老（导出整体包/ 与 发布更新包/）"),
)

# 0918 用户定：两周期 7 天保留 —— `_archive/` 与 `临时文件/` 里 ≥7 天未动的条目清除。
# ⚠ 引用保护必须做扎实：.gitignore 明确排除 _archive/（git 里 0 个文件），
#   这里清掉的东西**没有 git 历史可回滚**，所以「被文档/记忆点名的回滚路径」宁滥勿缺。
#   ⚠ 1009 用户定：这句里的「记忆」**不含按日期的历史日志**（判据 `DAILY_LOG_RE` →
#     `archive_ref_corpus_paths()`）——日志里的字面路径不该永久免清，否则 7 天规则被当日流水架空。
# 1028：客户端工具写死在工作空间根的 scratch 落点（OpenChamber 的截图、Playwright MCP 的
# console/page 快照）。它们不是产物，落点也不可配（工具以 cwd 为准）⇒ 目录留着、内容按保留期清。
# 只认这两条相对路径，不做通配：免得哪天写宽了把用户自己建的目录扫走。
CLIENT_TOOL_SCRATCH = (Path('.openchamber') / 'screenshots', Path('.playwright-mcp'))

PURGE_DAYS = 7
# 深扫永不清的结构性目录：_polish_hand=逐篇润色账本（进度/正文哈希/润色稿）；
# _backend_batch=GEO 回填链路的当日载荷（join 台账的依据）。它们是「明天从哪儿接着跑」的依据。
TEMP_KEEP_DIRS = {"_polish_hand", "_backend_batch"}
# 0922：GEO 载荷目录按企业分段（`_backend_batch_<企业名>`，见 gen_backend_batch.py——
#   两家客户同日跑 GEO 时，不分段的话 B 起批的 rmtree 会删掉 A 的批次目录且不报错）。
# ⚠ 这份名单**从企业注册表现算**，别改成 `startswith('_backend_batch')`：临时文件/ 下还躺着
#   `_backend_batch_backup_0918` / `_backend_batch_bak04` 这类**历史备份**，前缀匹配会把它们一并
#   永久保留（7 天回收对它们失效）。按注册表里的企业名逐条匹配才对得上。
def keep_temp_dirs():
    names = set(TEMP_KEEP_DIRS)
    try:
        with open(ROOT / 'publish-pipeline' / 'auth-manager' / 'enterprises.json', encoding='utf-8') as f:
            for e in (json.load(f).get('list') or []):
                names.add('_backend_batch_' + str(e))
    except Exception:
        pass          # 注册表读不到就按基础名单（宁少勿错：多留一个目录不致命，误留备份才是问题）
    return names
# 引用保护正则：抓文档/记忆里出现的 _archive 路径片段（截到空白/反引号/括号/引号/标点为止）。
# 这些片段是 AGENTS.md/记忆里写明的「回滚指引」，清了会让指引变死链。
# ⚠ 0918 踩坑：排除类里的 `）`（U+FF09）曾被手滑写成 `、`（U+3001）——一个字符之差，
#   `_archive/.../stray-root-profiles-0909/）**——0909` 整段被吞进片段，该被保护的回滚目录漏保护。
ARCHIVE_REF_RE = re.compile(r"_archive[/\\][^\s`'\")）、】〉；;，,>]*", re.UNICODE)
# 按日期的历史日志＝当日流水，不是回滚指引 ⇒ 1009 起**不进**引用保护语料（判据见
# `archive_ref_corpus_paths()`）。为什么不收：`.workbuddy/memory/2026-09-XX.md` 每晚由当日任务追加，
# 「某某文件已归档到 _archive/…」这种句子当天写一次就**永久免清**那条路径，而 `_archive/` 在
# .gitignore 里、清掉不可回滚 ⇒ 7 天保留被历史日志架空（1009 取证：连续七晚够龄 2,611 个只清 136 个、
# 罩住 2,475 个 ≈162.9 MB）。报表器 `工具脚本/tidy_archive_overdue.py` 与 `test_tidy_guard.py` 都
# import 这个常量——**不留第二份定义**（同一事实两处存＝必漂）。
DAILY_LOG_RE = re.compile(r"^\d{4}-\d{2}-\d{2}\.md$")
# 非脚本数据文件名（临时文件 深扫的点名保护面）。⚠ 长者在前 + 负向断言，理由同 DOC_NAME_RE：
# 不加负向断言 `history.jsonl` 会被切成假名字 `history.json`。
DOC_DATA_RE = re.compile(r"[\w\-\.]+\.(?:jsonl|json|xlsx|xls|docx|doc|csv|md|txt)(?![0-9A-Za-z])", re.UNICODE)
_doc_blob_cache = None
_archive_frag_cache = None
_archive_ref_cache = None

# 任何情况下都不许删的路径片段（防手滑/防规则写错）
PROTECTED_PARTS = {"auth-state", "input", "node_modules", "runtime", "chrome-win64",
                   "企业配图", "知识库", "示例企业A知识库", "示例企业B演唱会知识库", "示例品牌大数据知识库",
                   "example_client_a知识库", "example_client_e知识库", "_archive", ".git", "profiles",
                   # 0916: 长期工具脚本的持久存放处（被规则文档引用、随整体包分发），永不清
                   "工具脚本",
                   # 0920: 发布报告按企业分文件后的存放目录 publish-pipeline/out/report/<企业>.json。
                   #   文件名是动态的（企业名），落不进 PROTECTED_NAMES（那是精确名匹配），只能按目录名摁住；
                   #   全仓目前没有别的目录叫 report，无副作用。
                   "report",
                   # 0920: ZCode 专属信息备份（zcode-backup 存定时任务 prompt 原文等唯一备份）。
                   "zcode-backup",
                   # 0924: ZCode 卸载后 Agent 记忆库正本改放在 产物库/文档/Agent记忆库/（107 个主题文件，
                   #   Qoder 项目记忆位是指向它的联接）。⚠ 正本虽在 产物库 这棵受保护树下，仍单独点名一次：
                   #   这一层保护是"目录名精确匹配"，万一将来有人把 产物库 的整树豁免改成按子目录放行，
                   #   漏了这个名字就是**删掉全部跨会话记忆**（不可再生，与"误删＝失忆"同级）。
                   "Agent记忆库"}

# 1009 扩面的第二道边界：`guard()` 之外的「整棵不进入」名单 ＝ 名字级排除 ∪ 永不被删的 PROTECTED_PARTS。
# 为什么把 PROTECTED_PARTS 并进**扫描**名单：受保护部件下的文件在 apply 那晚只会逐个抛
# 「受保护路径，拒绝删除」（一行 ⚠ 跳过 × 文件数），既清不掉又刷屏；而体检（dry-run）里它们
# 还被算进「可删候选」——报出来的数与真跑得动的数不一致，比少扫一棵更坏。
# 实测落点＝`工具脚本\__pycache__`（1009 现算：22 个文件、最老 20+ 天）：`工具脚本` 在
# PROTECTED_PARTS 里（长期工具脚本的持久存放处，0916 定），所以它**不**进 B 段；要清它得由用户
# 先改保护边界，不该由扫描面代跑。断言＝`test_tidy_guard.py` 第 10 节「每个候选都不落在
# PROTECTED_PARTS 里」。
REGEN_EXTRA_SKIP = frozenset(PROTECTED_PARTS | REGEN_EXCLUDE_PARTS)
# profiles 例外：只允许删其中白名单缓存目录（由 guard 的 allow_profile_cache 放行）
# 1014：两类缓存都进 allow（让路闸照旧——A 段仍按 (企业,平台) 认「有人在用就不动」）
PROFILE_CACHE_ALLOW = set(CACHE_DIRS) | set(COMPONENT_CACHE_DIRS)

# 这些文件名无论在什么位置都不许删（断点 / 报告 / 配置 / 凭据）。
# guard 是最后一道闸，应该比调用点更严：0915 加回归测试时实测发现
# progress.json（发布断点）与 out\report.json 当时是「放行」的 —— 现行调用点碰不到它们，
# 但少一层保护就少一层，全仓同名状态文件一并摁住。
PROTECTED_NAMES = {
    "progress.json", "report.json", "config.json", "credentials.json",
    "cred1.json", "cred2.json", "cookies.json", "cookies_playwright.json",
    "publish-state.json", "enterprises.json", "company_config.json",
    "website_config.json", "website_progress.json",
}


# ---------------------------------------------------------------- 工具

def fmt(n):
    n = float(n)
    for unit in ("B", "KB", "MB"):
        if n < 1024:
            return f"{n:,.1f} {unit}"
        n /= 1024
    return f"{n:,.2f} GB"


class Tee:
    """同时写控制台与 UTF-8 日志 —— 定时任务无人值守，须留审计记录。

    ⚠ 用追加（a）不是覆盖（w）：定时任务在 A 段被跳过时会重试一次，
    覆盖写会把首轮的结果冲掉——0913 首轮清了 69 个文件 9.4 MB，重试写回 0 B，
    最后盘上只剩「释放 0 B」，汇报口径是「照抄日志」，等于首轮成果和证据都没了。
    """

    def __init__(self, path):
        self.fh = open(path, "a", encoding="utf-8")
        self.out = sys.stdout

    def write(self, s):
        try:
            self.out.write(s)
        except Exception:
            pass
        self.fh.write(s)
        return len(s)

    def flush(self):
        try:
            self.out.flush()
        except Exception:
            pass
        self.fh.flush()


def append_history(rec):
    try:
        HISTORY.parent.mkdir(parents=True, exist_ok=True)
        with open(HISTORY, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except OSError as e:
        print(f" ⚠ 运行历史写入失败: {e}")


def read_history(limit=120):
    out = []
    try:
        lines = HISTORY.read_text(encoding="utf-8").splitlines()[-limit:]
    except OSError:
        return out
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            out.append(json.loads(line))
        except ValueError:
            continue
    return out


def a_skip_streak(history, today, today_ran):
    """A 段连续多少晚「没清到任何东西」——**含今天这一轮**，且日期必须连续。

    这是给「安全闸写宽了不报错、只是不干活」那类静默失效用的探测器：
    0912/0913 两晚就是日志写着「⏭ 跳过」、退出码 0、看起来一切正常。

    ⚠ `today_ran`（本轮实得）必须传，不许省：本函数在 `append_history()` **之前**调用，
    台账里还没有今天那行；若靠台账取今天，每天第一轮就会把今天整晚漏掉 ⇒ 每天只跑一轮的
    正常调度下**永远差一晚**、够不到阈值 2 ⇒ 告警形同虚设（0920 实测：真实连 4 晚，首轮记 1）。
    """
    last_per_day = {}
    for r in history:
        d = str(r.get("date") or "")
        if d:
            last_per_day[d] = r          # 后来的覆盖先前的 = 该日最后一轮
    # 同一天可能已跑过一轮（如 --only-a 重试）：任一轮清到过东西，今晚就不算消极
    row = last_per_day.get(today)
    if row and row.get("a_ran"):
        today_ran = True

    nights = [bool(today_ran)]
    expect = dt.date.fromisoformat(today) - dt.timedelta(days=1)
    for d in sorted(last_per_day, reverse=True):
        if d == today:
            continue                     # 今天已按实参计过，别再拿台账那行重复计
        try:
            if dt.date.fromisoformat(d) != expect:
                break                    # 日期不连续（某晚没跑）＝链条断
        except ValueError:
            break
        nights.append(bool(last_per_day[d].get("a_ran")))
        expect -= dt.timedelta(days=1)

    streak = 0
    for ran in nights:
        if ran:
            break
        streak += 1
    return streak


def held_platform_key(p, profiles=None):
    """把「被让路的目录」折算成台账里的一句键：`企业/平台`（或工作空间相对路径）。

    台账里存的是 `{"示例企业B/baijiahao": 13.6, ...}` 这种可读键，
    而不是路径 —— 告警要能直接说清「哪个平台被永久让路了」。
    `profiles` 只在测试夹具里指到临时目录时才传；缺省就是本仓的 PROFILES。
    """
    base = PROFILES if profiles is None else Path(profiles)
    try:
        rel = Path(p).relative_to(base)
        parts = rel.parts
        return "/".join(parts[:2]) if len(parts) >= 2 else str(rel).replace("\\", "/")
    except ValueError:
        pass
    try:
        return str(Path(p).relative_to(ROOT)).replace("\\", "/")
    except ValueError:
        return Path(p).name


def merge_held_by(target, held):
    """把 [(路径, 字节数)] 累进 {企业/平台: MB} 字典。

    ⚠ 这里**不做四舍五入**：同一个平台往往有十几个缓存目录，逐次 round 会让
    各键之和与 `a_held_mb` 越差越远（实测 12 个键能差到 1.1 MB）。取整只在写台账那一步做。
    """
    for p, s in held:
        k = held_platform_key(p)
        target[k] = target.get(k, 0.0) + s / 1048576
    return target


def a_segment_worked(found_n, held_n):
    """本轮 A 段算不算「干了活」：清到了东西，**或者盘上根本没有被别人占住的目录**。

    ⚠ 不能用 `found_n > 0` 当判据（0920 前的写法）：一个可清缓存目录都没有的安静夜晚
    会被记成「没干活」，连着几晚就攒成 `a_skip_streak` 的假告警，且告警把原因指向
    「实例长期占用」这个**错根因** —— 安全闸这时压根没拦东西，就是没活可干。
    反过来 `found_n == 0 且 held_n > 0` 才是真要报的形态：可清的都被占住了。
    """
    return found_n > 0 or held_n == 0


def held_streaks(history, today, held_by_today, min_nights=2):
    """某个 (企业, 平台)**到今天为止**连续多少晚被让路 + 这几晚累计没清掉多少 MB。

    为什么需要这条：`a_skip_streak` 只看「整段有没有清到东西」。若某个平台每晚 0 点
    都恰好在发布，它会被**永久让路**，而其它平台每晚都在正常清、`a_ran` 恒为 true，
    整段级的告警永远不响 —— 它的缓存只涨不清，且查不出来。探测粒度必须跟让路粒度一致。

    ⚠ 只统计「**今天还被让路**」的平台：告警要管的是「现在还清不到」的那些；今天已没被
    让路的平台，哪怕前几晚连着被让路也不报 —— 那条链已经结束，下次就清掉了。
    ⚠ 回放到「某晚没有 `a_held_by` 明细」时必须 **break**（无法判断），绝不当成「没被让路」：
    旧版台账（0917 之前）没有这个字段，当成没被让路会把从今天往回数出的累计值整条丢掉，
    变成「只有能一直连到台账最旧那天的平台才可能告警」＝平台级告警永不触发
    （0920 实测：示例企业A/toutiao 连 4 晚、累计 386.6 MB，仍返回 `{}`）。
    """
    last_per_day = {}
    for r in history:
        d = str(r.get("date") or "")
        if d:
            last_per_day[d] = r          # 后来的覆盖先前的 = 该日最后一轮
    last_per_day.pop(today, None)        # 今天这轮台账还没写；用实参 held_by_today，别拿旧行

    running = {}
    for k, mb in (held_by_today or {}).items():
        try:                             # 今天这轮也算一晚
            running[k] = [1, float(mb)]
        except (TypeError, ValueError):
            running[k] = [1, 0.0]

    expect = dt.date.fromisoformat(today) - dt.timedelta(days=1)
    for d in sorted(last_per_day, reverse=True):
        try:
            if dt.date.fromisoformat(d) != expect:
                break                    # 日期不连续（某晚没跑）＝链条到此为止
        except ValueError:
            break
        by = last_per_day[d].get("a_held_by")
        if not isinstance(by, dict):
            break                        # 该晚没记平台明细＝无法判断是否被让路，到此为止
        for k in [k for k in running if k not in by]:
            del running[k]               # 该晚有明细且确实没被让路 ＝ 这条链断在这里
        for k, mb in by.items():
            if k not in running:
                continue                 # 今天没被让路的平台不进统计
            running[k][0] += 1
            try:
                running[k][1] += float(mb)
            except (TypeError, ValueError):
                pass
        expect -= dt.timedelta(days=1)
    return {k: (v[0], v[1]) for k, v in running.items() if v[0] >= min_nights}


def seg_rows_by_day(history, key):
    """某段「按天归拢」的台账行：只认**该段真跑过**的轮次，该日最后一轮为准。

    ⚠ 必须按段记「跑没跑」：`--only-a` 那轮只跑 A/A2，B/C/归档/7 天保留 压根没执行；
    若把这种轮次当成「跑了个 0」，连续性回放会把「没跑」读成「安静的一晚」⇒ 攒出假告警
    （与 0920 修的 `a_skip_streak` / `held_streaks` 是同一类错，别再犯）。
    旧版台账没有 `segs` 字段 ⇒ 返回空 ⇒ 链条自然断在最早那行（无法判断就不判）。
    """
    out = {}
    for r in history:
        sd = r.get("segs")
        if not isinstance(sd, dict):
            continue
        rec = sd.get(key)
        if not isinstance(rec, dict) or not rec.get("ran"):
            continue
        d = str(r.get("date") or "")
        if d:
            out[d] = rec          # 后来的覆盖先前的 = 该日最后一轮跑过该段的
    return out


def _seg_nums(rec):
    """从一段的台账记录里取 (够龄候选, 实际动了, 被保护/让路) 三个整数。"""
    def num(k):
        try:
            return int(rec.get(k) or 0)
        except (TypeError, ValueError):
            return 0
    return num("cand"), num("did"), num("gated")


def _seg_examined(rec):
    """该段本轮**看得见的条目数**（扫描面）：进到入口判据、但**还没**过年龄/体积阈值的那些。

    ⚠ 这一项存在的唯一理由是「判据变窄」与「真的没有」在 `cand` 上长得一模一样：
    两者都让 `cand=0`。旧版台账没有 `examined` ⇒ 取 0，配合 `SEG_SURFACE_MIN_BASE`
    的要求（基线 <50 不判），老台账不会被误读成「扫描面归零」。
    """
    try:
        return int(rec.get("examined") or 0)
    except (TypeError, ValueError):
        return 0


def _surface_shape(examined, base):
    """把「本轮扫描面」归成形态：`"zero"`（归零）／`"drop"`（骤降）／`None`（正常）。

    基线太小不判——这段本来就零星时，10→2 也是「骤降」，但那是噪音不是失效。
    """
    if base < SEG_SURFACE_MIN_BASE:
        return None
    if examined <= 0:
        return "zero"
    if examined <= base * SEG_SURFACE_DROP_RATIO:
        return "drop"
    return None


def _seg_surface(rows, today, examined_today):
    """③ 扫描面判定：返回 `None` 或 `{"mode","base","examined","nights"}`。

    `rows` ＝ `seg_rows_by_day()`（只含该段真跑过的晚，今天那行还没落台账）；
    `examined_today` ＝ 本轮实得，由调用方传入（同 `a_skip_streak` 的 today_ran，别再犯
    「等台账里有今天才计数」那类错）。基线取窗口内**最多**的一晚，而不是平均——平均值会被
    已经降下来的那几晚拖低，让骤降越报不出来（同 A 段「只收不抬」的口径）。
    """
    base = 0
    seen_any = False
    expect = dt.date.fromisoformat(today) - dt.timedelta(days=1)
    for _ in range(SEG_SURFACE_BASE_NIGHTS):
        prev = rows.get(expect.isoformat())
        if prev is None:
            break                        # 该晚没跑过该段（或台账太旧）＝基线到此为止
        seen_any = True
        base = max(base, _seg_examined(prev))
        expect -= dt.timedelta(days=1)
    if not seen_any:
        return None                      # 一晚可比数据都没有 ⇒ 无法判断，不判
    mode = _surface_shape(examined_today, base)
    if not mode:
        return None
    nights = 1
    expect = dt.date.fromisoformat(today) - dt.timedelta(days=1)
    while True:
        prev = rows.get(expect.isoformat())
        if prev is None:
            break
        if _surface_shape(_seg_examined(prev), base) != mode:
            break
        nights += 1
        expect -= dt.timedelta(days=1)
    return {"mode": mode, "base": base, "examined": examined_today, "nights": nights}


def _seg_streak(rows, today, ok):
    """从今天往回数「连续多少晚满足 `ok(cand, did, gated)`」（今天这晚由调用方保证满足）。

    `rows` 是 `seg_rows_by_day()` 的结果 —— 只含**该段真跑过**的轮次，所以某一晚没跑过
    （或台账太旧没记）时链条自然断在这里，这正是要的：无法证明连续就不报。
    """
    nights = 1
    expect = dt.date.fromisoformat(today) - dt.timedelta(days=1)
    while True:
        prev = rows.get(expect.isoformat())
        if prev is None:
            break
        if not ok(*_seg_nums(prev)):
            break
        nights += 1
        expect -= dt.timedelta(days=1)
    return nights


def seg_idle_findings(history, today, segs_today, min_cand=None, min_nights=None):
    """B / C / 脚本归档 / 7 天保留 四段的静默失效判定（**纯判定、不打印**，便于逐条断言）。

    `segs_today`：`{key: {"ran": bool, "cand": int, "did": int, "gated": int, "examined": int}}`
      ran      = 本轮该段跑没跑（`--only-a` 那轮全为 False）
      cand     = 够龄候选数（**含**被保护/让路挡住的那些）
      did      = 实际动了几个（清掉／搬走）
      gated    = 其中被保护判据挡住、或被安全闸让路的个数
      examined = 扫描面：本轮**看得见的条目数**（进到入口判据、还没过年龄阈值的那些）
    返回 `[{"key","label","kind","nights",...}]`，`kind`：
      `"blocked"` —— 本轮有 ≥`min_cand` 个够龄候选却一个没动（保护/让路判据把整段挡死了）；
      `"idle"`    —— 连续 ≥`min_nights` 晚「既没候选也没干活」（扫描面很可能已失效）；
      `"surface"` —— **扫描面归零或骤降**（当晚就报）：判据自己写窄了（目录/正则/扩展名/
                     扫描根），而不是盘上真的没有。
    `nights` ＝从今天往回连了多少晚（含今天）满足该形态。

    为什么要三层：这一整类失效（0912/0913 A 段、0920 `_archive` 880 个够龄条目 100% 被
    引用保护挡住）在报告里都只表现为「0 个」，与「真的没有」长得一模一样。
    ①② 要攒够候选或攒够晚数才响（响应慢但极稳），③ 补的就是「第一晚就响」这一格。
    ⚠ `nights` 的用处是**只在形态刚出现那晚打 ⚠**、持续时降级成一行 ℹ（见 main）：
    `_archive` 这种「全部够龄条目都是文档点名的回滚路径」是稳定状态，晚晚打 ⚠ 会变成
    谁都懒得看的告警洪水 —— 探测器的价值在于**变化**与**首次出现**，不在于每晚复读。
    """
    min_cand = SEG_BLOCK_MIN_CAND if min_cand is None else min_cand
    min_nights = SEG_IDLE_WARN_NIGHTS if min_nights is None else min_nights
    out = []
    for key, label in SEG_DEFS:
        rec = (segs_today or {}).get(key) or {}
        if not rec.get("ran"):
            continue                     # 本轮没跑该段（如 `--only-a`）⇒ 本轮不判
        cand, did, gated = _seg_nums(rec)
        rows = seg_rows_by_day(history, key)
        # ① 「够龄候选一大堆、一个都没动」——形态刚出现那晚才值得 ⚠
        if did == 0 and gated >= min_cand:
            out.append({"key": key, "label": label, "kind": "blocked",
                        "cand": cand, "gated": gated,
                        "nights": _seg_streak(rows, today,
                                              lambda c, d, g: d == 0 and g >= min_cand)})
        # ② 跨晚连续性「既没候选也没干活」——输入由日常产出，连着这么多晚空不正常
        idle_fired = False
        if cand == 0 and did == 0:
            nights = _seg_streak(rows, today, lambda c, d, g: c == 0 and d == 0)
            if nights >= min_nights:
                out.append({"key": key, "label": label, "kind": "idle", "nights": nights})
                idle_fired = True
        # ③ 扫描面变窄（当晚报）：看得见的条目归零或骤降到基线的 1/5 以下
        # ⚠ ② 已经报过的段不再重复报 ③：两者的观感是同一件事（这段什么也没扫到），
        #   ② 的证据更强（连着 N 晚），③ 只是把同一晚的「扫描面」也念一遍 ⇒ 去重减噪。
        surf = _seg_surface(rows, today, _seg_examined(rec))
        if surf and not idle_fired:
            out.append({"key": key, "label": label, "kind": "surface",
                        "nights": surf["nights"], "mode": surf["mode"],
                        "base": surf["base"], "examined": surf["examined"]})
    return out


def hold_evidence(held_by, profiles=None, lockdir=None, started_map=None, pages=None,
                  hold_min=RESIDUAL_HOLD_MIN):
    """把「被让路的 (企业, 平台)」按**有没有发布迹象**分两拨，供「疑似残留实例」告警用。

    为什么需要：让路判据只看「chrome 进程是否占着 user-data-dir」，不看实例还在不在干活。
    一次发布没正常收尾（进程被强杀）会留下**残锁 + 一个没人管的窗口**，它一直占着 profile，
    于是这个平台的缓存**永远清不到**——0920 实测示例企业A/toutiao 连 4 晚 386.6 MB 就是这个形态，
    而当时日志里「忽略残锁」与「实例在用」是两行各自独立的话，没人把它们对起来看。

    ⚠ **只报告，绝不据此改变让路判据**（让路仍由 `busy_info` 决定）：chrome 进程真占着
    user-data-dir，清它的缓存就会打断它；判成残留也只提示人工去关，不擅自放行清理。

    证据两类（0928 用户定，从「只有残锁」扩成两路）：
      ①**残锁**点名这个 (企业, 平台) —— 那次发布没收尾，最硬的证词（判据与 `busy_info` 同源）。
      ②**无未过期锁 ＋ 无 15 分钟内心跳 ＋ 进程连续占用 > `RESIDUAL_HOLD_MIN` 分钟** ⇒ 也点名。
        这条治的是 0927 那种形态：一次性修复脚本（`工具脚本/repair-example_d-0927.js`）留下一个
        停在后台表单页的窗口，**没有管线锁**（只有 Chrome 自带的 0 字节 `Profile.lock`）、心跳早
        过期 ⇒ 原判据永远不响，只能靠②「连续 ≥3 晚被让路」间接暴露，每晚让路 55.3 MB。
      ③真在干活（未过期锁 / 15 分钟内心跳）⇒ **不报**。
    ⚠ 原条目那句「刻意不把『既没心跳也没锁』判成残留，宁缺勿滥」**0928 起作废**，改由时长闸
    （>2 小时）把关；`pages` 里的 URL 只是**标注**（命中 `BACKEND_FORM_HINTS` 就写「像后台表单页」），
    不进判据 —— 名单漏一处也不该让告警静默。
    ⚠ `started_map=None`（调用方没给）＝这一路不判；传**空字典**＝查过了、确实没进程占着 ⇒ 不判。
    两种都不出声是故意的：前者由 main 负责接线（有源码断言），后者本来就没有残留可言。

    返回 (live, dead)：live = {键: 证据}；dead = {键: (证据, 让路体量 MB)}。
    """
    prof_root = PROFILES if profiles is None else Path(profiles)
    lock_root = (PIPELINE / "auth-state" / "locks") if lockdir is None else Path(lockdir)

    live, stale = {}, {}
    now = time.time()
    for hb in list(prof_root.glob("*/*/.publishing")) + list(prof_root.glob("*/.publishing")):
        try:
            age = now - hb.stat().st_mtime
        except OSError:
            continue
        if age * 1000 < HEARTBEAT_TTL_MS:
            live[held_platform_key(hb.parent, prof_root)] = f"有 .publishing 心跳（{int(age / 60)} 分钟前）"

    now_ms = time.time() * 1000
    for lk in sorted(lock_root.glob("*.lock")):
        try:
            age_ms = now_ms - lk.stat().st_mtime * 1000
        except OSError:
            continue
        meta = {}
        try:
            meta = json.loads(lk.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            pass
        ent, plat = meta.get("ent"), meta.get("platform")
        key = f"{ent}/{plat}" if ent and plat else None
        if lock_is_stale(meta, age_ms):
            if key:
                stale[key] = (f"有残锁 {lk.name}（{int(age_ms / 60000)} 分钟未续期"
                              + ("，持有进程已退出" if meta.get("pid") and not pid_alive(meta["pid"]) else "")
                              + "）")
            continue
        if key:
            live[key] = f"有发布锁 {lk.name}（{int(age_ms / 60000)} 分钟前续期）"

    def _pages_hint(udd):
        """把「这个实例停在哪几页」拼成一句标注；取不到也要**明说取不到**，不许留空当「没事」。"""
        if pages is None:
            return "；页面：本轮没查（只在有让路时才查）"
        if udd not in pages:
            return "；页面：拿不到该实例的 CDP 端口（无头/未开端口）"
        urls = pages.get(udd) or []
        if not urls:
            return "；页面：实例里没有工作页（只剩空白页）"
        hit = any(any(h in u for h in BACKEND_FORM_HINTS) for u in urls)
        return "；页面%s：%s" % ("（像后台表单/编辑页）" if hit else "",
                                " 、 ".join(u[:90] for u in urls[:2]))

    dead = {}
    for k, mb in (held_by or {}).items():
        if k in live:
            continue                         # 真在干活（发布中/篇间休息）⇒ 让路是对的，不点名
        try:
            size = float(mb)
        except (TypeError, ValueError):
            size = 0.0
        if k in stale:                       # ①残锁点名它、profile 却仍被占着 ⇒ 疑似残留实例
            dead[k] = (stale[k], size)
            continue
        if started_map is None:              # 调用方没接线 ⇒ ②这路不判（main 有源码断言守着）
            continue
        udd = os.path.normcase(os.path.normpath(str(prof_root / k.replace("/", os.sep))))
        st = started_map.get(udd)
        if st is None:
            continue                         # 此刻没有进程占着这个 profile（只被心跳挡住）⇒ 不是残留
        age_min = (dt.datetime.now() - st).total_seconds() / 60
        if age_min <= hold_min:
            continue                         # ③占得不久：可能是人工正在补发，不点名
        dead[k] = ("无未过期发布锁、无 %d 分钟内心跳，进程已连续占用 %.1f 小时（>%d 分钟）%s"
                   % (HEARTBEAT_TTL_MS // 60000, age_min / 60.0, hold_min, _pages_hint(udd)), size)
    return live, dead


def residual_instance_warning_lines(dead, longrun_rows):
    r"""③类「疑似残留实例」告警的**行清单**（调用方逐行 print；1009 review I1 收口）。

    ⚠ 契约（这次收口的就是它）：**这个块只要有行，第一行必须以「⚠ 告警：」开头**。
      00:00 瘦身任务的转写合同只搬「日志里出现的每一行 `⚠ 告警：` 与 `ℹ` 行」⇒ 裸行的告警
      写给人看却没人念：长跑那行原先就是裸的 `   ⚠ 疑似残留实例（长跑未让路）：…`，
      报告整条不转述也算合规（1009 review I1）。断言＝`test_tidy_busy_gate.py` 第 13 节
      （行为断言＋「把守卫换成只认 dead 就必须判负」的变体证明）。
    ⚠ 仍然**只报告、不代关**：这里的任何一行都不放行清理（让路判据只由 `busy_info()` 的
      `prefixes` 决定），也绝不写进台账 `a_held_by`。
    dead         ＝ `hold_evidence()` 的常规那一路 {企业/平台: (证据, MB)}
    longrun_rows ＝ 长跑那一路 {企业/平台: (证据, MB, 连续占用分钟)}；同键已在 dead 里的不重复念。
    """
    if not dead and not longrun_rows:
        return []
    lines = ["\n⚠ 告警：以下 (企业, 平台) 有进程占着 profile，却拿不出「真在发布」的证据"
             "（残锁点名，或**无锁＋心跳过期＋连续占用 >%d 小时**），疑似残留实例："
             % (RESIDUAL_HOLD_MIN // 60)]
    for k, (why, mb) in sorted((dead or {}).items(), key=lambda x: -x[1][1]):
        lines.append("    %s：%.1f MB 未清；%s" % (k, mb, why))
    for k, (ev, _mb, mins) in sorted((longrun_rows or {}).items(), key=lambda x: -x[1][1]):
        if k in dead:
            continue      # 常规那一路已经点过名，同一件事只念一遍
        lines.append("    ⚠ 疑似残留实例（长跑未让路）：%s（%.0f 分钟）—— %s；"
                     "本轮未让路、已尝试清理，若反复出现＝没人管的窗口，请人工关闭该实例"
                     "（**只报告，不代关**）" % (k, mins, ev))
    lines.append("    只报告、不擅自清理（进程真占着 user-data-dir，清缓存会打断它）"
                 "—— 请人工关掉该残留窗口/实例。")
    return lines


# ---------------------------------------------------------------- 引用保护语料的「声明面」
# 1009（review I2）：引用保护到底读哪几处＝这张表，**只此一处**。两个读语料的函数
# （`rule_doc_blob()` 取前三个面、`archive_ref_blob()` 取全部五个面）与运行时地板
# `corpus_face_texts()` 都从 `corpus_faces()` 取文件，不留第二份名单（同一事实两处存必漂）。
RULE_DOC_FACE_NAMES = ("AGENTS.md", "规范/*.md", ".workbuddy/skills/**/*.md")
MEMORY_CORPUS_FACE_NAMES = (".workbuddy/memory/*.md（按日期的历史日志不算）",
                            "产物库/文档/Agent记忆库/*.md")


def corpus_faces():
    """引用保护语料的**逐面文件清单**：`((面名, [Path, …]), …)`，规则面在前、记忆面在后。

    这一层只**枚举**、不判保护（判保护在 `archive_item_protected()`）。
    ⚠ Agent 记忆库**连目录都不在**＝这里直接抛（1009 之前就有的那条 fail-loud，原样保留）；
      目录在、里面一个 .md 都没有／整面读不到＝由 `corpus_face_texts()` 的地板拦下
      （那是 1009 review I2 补的洞：原先只有目录缺失这一面会响，其余各面 glob 到空就当「没人被保护」）。
    """
    canon_mem = ROOT / "产物库" / "文档" / "Agent记忆库"
    if not canon_mem.is_dir():
        # 测不到不许静默跳过：宁可整轮报错，也不能带着缺保护的语料去 --apply
        raise RuntimeError("Agent 记忆库正本不存在：%s —— 引用保护会缺一大块语料，先恢复再跑" % canon_mem)
    return (
        ("AGENTS.md", [ROOT / "AGENTS.md"]),
        ("规范/*.md", sorted((ROOT / "规范").glob("*.md"))),
        (".workbuddy/skills/**/*.md", sorted((ROOT / ".workbuddy" / "skills").rglob("*.md"))),
        (".workbuddy/memory/*.md（按日期的历史日志不算）",
         sorted(p for p in (ROOT / ".workbuddy" / "memory").glob("*.md")
                if not DAILY_LOG_RE.match(p.name))),          # ← 1009 起：按日期的历史日志摘出去
        ("产物库/文档/Agent记忆库/*.md", sorted(canon_mem.glob("*.md"))),
    )


def corpus_face_texts(named):
    """按面读取正文，并钉**运行时地板**：任一声明面「一个可读文件都没有」就抛 RuntimeError。

    为什么必须有这道地板（1009 review I2 的实测爆破半径，⚠ 当日数不作现行值）：
      · Agent 记忆库存在但为空 ⇒ `_archive` 可清 505 → 738 个 / 14.1 MB
      · `规范/` 改名 ⇒ 996 个 / 70.7 MB
      · 整份语料读不到 ⇒ 全部 2,475 个 / 162.9 MB
    三种形状原先都**照常跑完并真删**——「读不到语料」在报告里的表现就是「没人被保护」，
    而 `_archive/` 在 .gitignore 里、git 0 个追踪文件 ⇒ 引用保护是唯一安全网。
    doctrine 与既有的「Agent 记忆库正本不存在 ⇒ RuntimeError」同一条：测不到不许静默当成没有。
    ⚠ 逐文件 OSError 仍然**只跳那一个文件**（一个坏文件不该拖垮整轮）；地板管的是「一整面空掉」。
    """
    parts = []
    for name, files in named:
        got = []
        for p in files:
            try:
                got.append(p.read_text(encoding="utf-8", errors="replace"))
            except OSError:
                continue
        if not got:
            raise RuntimeError(
                "引用保护语料的面「%s」读不出任何文件（枚举到 %d 个候选）——"
                "读不到语料 ≠ 没人被保护：这一面点名的 `_archive` 回滚指引会整块失去保护，"
                "purge 就把它们当够龄条目删掉（`_archive/` 不进 git、不可回滚）。"
                "先恢复该面再跑（同「Agent 记忆库正本不存在」那条 doctrine）。"
                % (name, len(files)))
        parts += got
    return parts


def rule_doc_blob():
    """规则文档全文拼合（「被点名脚本/数据文件」的语料）。

    扫的面＝AGENTS.md ＋ 规范/*.md ＋ .workbuddy/skills/**/*.md，即「规则指向的脚本」
    这句话的全部落点。⚠ **刻意不含两侧记忆**：记忆里写着回归测试的示例假名字
    （如 `VERSION.js`——「少了后缀断言会被切出来」那条教训的原文），拿记忆当语料
    会把示例当成真资产保护（0918 实测）。记忆里指向的回填生成器都住在
    `_backend_batch/`（TEMP_KEEP_DIRS）或 `skills/`、`工具脚本/`，不受影响。
    ⚠ 1009（review I2）：这三个面各有一道**运行时地板**（`corpus_face_texts()`）——整面读不到
    就抛 RuntimeError，不许静默当成「没有规则文档」；断言＝`test_tidy_guard.py` 第 12 节。
    """
    global _doc_blob_cache
    if _doc_blob_cache is not None:
        return _doc_blob_cache
    named = [(n, fs) for n, fs in corpus_faces() if n in RULE_DOC_FACE_NAMES]
    _doc_blob_cache = "\n".join(corpus_face_texts(named))
    return _doc_blob_cache


def archive_ref_corpus_paths():
    """引用保护语料里**「记忆那一半」**的文件清单（规则文档那一半由 `rule_doc_blob()` 提供，
    `archive_ref_blob()` 把两者拼起来）。⚠ 测试与报表器都靠这份清单自证「扫了哪些面」——
    少一个扫描面＝静默失效（本仓老教训）。

    **1009 用户判定（本函数存在的理由）：把按日期的历史日志 `.workbuddy/memory/2026-09-XX.md` 摘出去。**
    原先它们也进语料，配上「历史日志不改写」那条规则 ⇒ 任何归档路径只要在当晚日志里被写过一次就
    **永久免清**；而 `_archive/` 在 `.gitignore` 里、git 0 个追踪文件 ⇒ 引用保护是唯一安全网，
    7 天保留于是被架空（1009 取证：连续七晚够龄 2,611 个只清 136 个、罩住 2,475 个 ≈162.9 MB＝
    `_archive` 现存的 99%）。0921 那句「0818 日志属历史记录，不改」讲的是**别重写历史内容**，
    **不等于**「日志里的字面路径永久拥有保护权」。摘出后保护面只剩三样：
    活文档（AGENTS.md ＋ 规范/*.md ＋ .workbuddy/skills/**/*.md）＋ 应用侧项目记忆 MEMORY.md
    ＋ Agent 记忆库主题文件（主题件仍进语料：它们是跨会话的**现行**定论，不是当日流水）。
    回归＝`test_tidy_guard.py` 第 11 节（含「把下面那层过滤换成 glob("*.md") 就必须判负」的变体证明）。
    """
    # 文件清单来自 `corpus_faces()` 的后两个面（.workbuddy/memory 非日期件 ＋ Agent 记忆库主题件）。
    # Agent 记忆库正本（0924 迁入工作空间；旧写法走 `~/.zcode/cli/memories/**/memory` 联接穿透，
    # ZCode 卸载后那条路不存在 ⇒ 若不改正本路径，这批记忆里写的回滚指引会**集体失去保护**，
    # 下一轮 7 天保留就把它们点名的归档目录当成可清条目删掉——典型的"少一个扫描面"静默失效）
    # ⇒ 目录缺失在 `corpus_faces()` 里直接抛；目录在、里面全空或全读不到，由
    #   `corpus_face_texts()` 的地板抛（1009 review I2 补的洞，断言＝test_tidy_guard.py 第 12 节）。
    return [p for n, fs in corpus_faces() if n in MEMORY_CORPUS_FACE_NAMES for p in fs]


def archive_ref_blob():
    """规则文档 + 记忆（**1009 起不含按日期的历史日志**）的全文拼合，仅用于 `_archive/` 引用保护。

    为什么要单独一份语料：项目记忆与主题记忆里写着一批回滚指引（0921 用户点名的
    `memory-backup-20260915/` 就是），不扫它的话那些回滚路径会漏保护；但**「被点名脚本」不能用它**——
    记忆里还写着测试示例的假名字（见 `rule_doc_blob` 的说明），会把示例当资产。两份语料各管各的。
    文件清单＝`rule_doc_blob()` 的三个扫描面 ＋ `archive_ref_corpus_paths()`。
    """
    global _archive_ref_cache
    if _archive_ref_cache is not None:
        return _archive_ref_cache
    named = [(n, fs) for n, fs in corpus_faces() if n in MEMORY_CORPUS_FACE_NAMES]
    blob = rule_doc_blob() + "\n" + "\n".join(corpus_face_texts(named))
    # 地板的另一半：五个面都读得出来、却抓不出**任何**一条 `_archive/...` 片段，同样等于
    # 「没有东西被保护」——那只会是 ARCHIVE_REF_RE 或语料本身坏了，绝不是「今晚刚好没人写回滚指引」
    #   （片段数现算＝跑 `工具脚本/tidy_archive_overdue.py --days 7` 看报告头「生产 blob 片段 N 条」）。
    #   带着空片段集去 --apply＝整棵 `_archive/` 全量放清。
    if not archive_ref_fragments(blob):
        raise RuntimeError(
            "引用保护语料（%s 个字符）里一条 `_archive/...` 片段都没抓到——片段集为空＝保护面为 0，"
            "可清面会直接膨胀到 `_archive` 的全量（1009 实测 2,475 个 / 162.9 MB）。"
            "先查 ARCHIVE_REF_RE 与语料内容，别带着空语料去 --apply。" % format(len(blob), ","))
    _archive_ref_cache = blob
    return _archive_ref_cache


def documented_script_names():
    """规则文档与两侧记忆里点名过的脚本文件名集合（`--archive-scripts-days` 的第二条判据）。

    为什么要有这条：原先只有「N 天没动」一条判据，而 `临时文件/` 只有 9 天历史 ——
    30 天阈值永远不触发，降到 7 天又会误伤被文档当可复用生成器点名的脚本
    （0917 实测：7 天档 120 个里就有 `gen_example_b_geo_list_0909.py` 一个）。
    纯年龄分不出「可复用资产」和「一次性脚本」，所以再加一条「有没有被文档点名」。
    ⚠ 0918：原清单里还有根目录 `平台改写风格规则.md`——该派生册已删除（用户定），
       故从清单移除（保留一个不存在的路径会变成"永远命中不了"的静默降级）。
    """
    return set(m.group(0) for m in DOC_NAME_RE.finditer(rule_doc_blob()))


def documented_file_names():
    """被点名的脚本名 + 数据文件名（临时文件 深扫的引用保护面；宁滥勿缺）。"""
    blob = rule_doc_blob()
    names = set(m.group(0) for m in DOC_NAME_RE.finditer(blob))
    names.update(m.group(0) for m in DOC_DATA_RE.finditer(blob))
    return names


def archive_ref_fragments(blob):
    r"""文档/记忆里被点名的 `_archive/...` 路径片段集合。

    归一化：`\` → `/`（文档里两种分隔符都出现，候选统一用 `/` 比）、去尾分隔符、小写、带缓存。
    """
    global _archive_frag_cache
    if _archive_frag_cache is None:
        _archive_frag_cache = {f.replace("\\", "/").rstrip("/").lower()
                               for f in ARCHIVE_REF_RE.findall(blob)}
    return _archive_frag_cache


def archive_item_protected(p, blob=None):
    """该 `_archive/` 下的路径是否被规则文档/记忆**精确引用**（被引用的＝回滚指引，不清）。

    匹配规则（0918 定，吃过一次亏）：把文档里抓到的 `_archive/...` 片段归一化
    （去尾分隔符、小写）成集合，然后——
      · 文件自身的相对路径命中该集合，或
      · 它的**某层祖先目录**的相对路径被「整段精确」引用（如 `_archive/202608/` 整目录被点名）
    ⇒ 保护。
    ⚠ **不能用子串/前缀包含匹配**：文档里只要有一条 `_archive/202609/xxx/` 的引用，
    `_archive/202609` 这个短前缀就是它的子串 ⇒ 整个 202609 树被误保护（0918 首版实测
    保护数飙到 1454、清除数归零，就是这个原因）。必须精确等值匹配才放得开该清的。

    语料＝`archive_ref_blob()`（规则文档 ＋ 项目记忆 MEMORY.md ＋ Agent 记忆库主题文件；
    **1009 起不含按日期的历史日志**，理由见 `archive_ref_corpus_paths`）——**不是** `rule_doc_blob()`：
    记忆里写着回滚指引，漏扫会漏保护；但反过来「被点名脚本」也不能用这份（见该函数说明）。
    """
    if blob is None:
        blob = archive_ref_blob()
    try:
        rel = Path(p).resolve().relative_to(ARCHIVE.resolve())
    except ValueError:
        return False
    frags = archive_ref_fragments(blob)
    cands = {("_archive/" + "/".join(rel.parts)).lower()}
    acc = ""
    for seg in rel.parts[:-1]:
        acc = (acc + "/" + seg) if acc else seg
        cands.add(("_archive/" + acc).lower())
    if not any(c in frags for c in cands):
        return False
    # 1014：引用保护有过期日。年龄口径与该文件 mtime 一致——purge_archive 判「够龄」用的也是 mtime，
    #   两处必须同口径，否则同一个文件今晚算 6 天、明晚算 8 天。取不到 mtime 时按**受保护**处理
    #   （判据缺失不许反过来变成放行理由）。
    try:
        age_days = (time.time() - Path(p).stat().st_mtime) / 86400
    except OSError:
        return True
    if age_days <= ARCHIVE_PROTECT_MAX_DAYS:
        return True
    top2 = "/".join(rel.parts[:2]).lower()
    if any(top2 == k or rel.parts[0].lower() == k for k, _why in ARCHIVE_KEEP_REFERENCED):
        return True
    PROTECT_EXPIRED.append("/".join(rel.parts))
    return False


def dir_size(p):
    total = 0
    for root, _dirs, files in os.walk(p):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


def root_child_sizes():
    """工作空间总量 + 各顶层条目的体积（报告「剩余空间在哪」用）。

    单独抽出来是为了**只走一遍全盘**：总量本来就要算（`dir_size(ROOT)`），
    再为那行 top 6 走一遍不值当（3.28 GB / 单轮 3 秒也是成本）。各子树互不重叠，
    所以「逐个子项 dir_size 再求和」正好等于一次全盘遍历。
    """
    out = []
    total = 0
    try:
        children = sorted(ROOT.iterdir())
    except OSError:
        return 0, out
    for p in children:
        try:
            s = p.stat().st_size if p.is_file() else dir_size(p)
        except OSError:
            s = 0
        out.append((p.name, s))
        total += s
    return total, out


def pid_alive(pid):
    """进程是否存活（Windows 上 os.kill(pid, 0) 不可靠，用 tasklist）。

    探测不了就当存活 —— 保守方向是「让路」，不会删到正在发布的东西。
    """
    try:
        raw = subprocess.run(["tasklist", "/FI", f"PID eq {int(pid)}", "/NH", "/FO", "CSV"],
                             capture_output=True, timeout=20).stdout or b""
        return str(int(pid)).encode() in raw
    except Exception:
        return True


def lock_is_stale(meta, age_ms):
    """发布锁是否已判残（判据与 lib/publock.js 的 TTL_MS / HEARTBEAT_MS 同口径）。

    ⚠ 只此一处实现：`busy_info`（决定让路）与 `hold_evidence`（点名残留实例）都调它 ——
    两处若各写一份，会出现「一边说残锁已忽略、另一边还拿它当证据」的分歧。
    """
    pid = meta.get("pid")
    return age_ms > LOCK_TTL_MS or bool(pid and age_ms > LOCK_HEARTBEAT_MS * 3 and not pid_alive(pid))


def chrome_user_data_dirs():
    """正在运行的 chrome 进程的 --user-data-dir 列表（取不到则抛异常）。

    Windows 没有 pid 定向的简单查询，用 PowerShell 取命令行；必须把 PowerShell 的
    输出编码固定成 UTF-8，否则中文 profile 路径会被 GBK 控制台吃坏（driver.js:46 同款做法）。
    """
    ps = ('[Console]::OutputEncoding=[Text.Encoding]::UTF8;'
          'Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | '
          'ForEach-Object { $_.CommandLine }')
    raw = subprocess.run(["powershell", "-NoProfile", "-Command", ps],
                         capture_output=True, timeout=60).stdout or b""
    text = raw.decode("utf-8", errors="replace")
    dirs = []
    for m in re.finditer(r'--user-data-dir=(?:"([^"]+)"|([^\s"]+))', text):
        d = (m.group(1) or m.group(2) or "").strip().strip('"')
        if d:
            dirs.append(os.path.normcase(os.path.normpath(d)))
    return dirs


CHROME_STARTED_STATS = {}   # 最近一次真探测的解析计数：{"lines","with_udd","distinct_udd","parsed","swallowed"}
CHROME_STARTED_AT = {}      # 最近一次真探测的 {normcase(user-data-dir): 启动时刻}，供残留告警复用、免得再调一次 PowerShell


def parse_chrome_started_lines(text):
    """解析 PowerShell 回的每行 `yyyyMMddHHmmss<TAB>CommandLine` → ({user-data-dir: 启动时刻}, stats)。

    为什么单拆成纯函数：0928 之前这里是「行内直接 strptime + except 静默吞」，而
    `Get-CimInstance ... CreationDate.ToString()` 给的是**中文区域格式** `2026/9/24 18:34:24`，
    按 DMTF 串 `%Y%m%d%H%M%S` 解析每行必抛 ValueError、被 except 逐行吞掉 ⇒ 字典恒空 ⇒
    `busy_info` 走「探测不到就保守让路」的退路 ⇒ `HOLD_YIELD_MAX_MIN`（0920 用户定的「同一实例
    连续占用 >3 小时不再让路」）**一晚都没生效过**，一个忘关的后台表单页就能把 A 段按住无限期
    （0925/0926/0927/0928 四轮日志里「长跑实例不再让路」那行命中数全为 0）。
    现在：①PS 端固定输出 `ToString("yyyyMMddHHmmss")`，不再随区域设置变；②解析计数外带，
    吞掉行数 >0 时 `busy_info` 会在报告里打一行 ⚠ —— 格式再漂就当场看得见。
    日期时间部分是**本机时区**，别再拿它去和 UTC 换算。
    """
    out, stats = {}, {"lines": 0, "with_udd": 0, "distinct_udd": 0, "parsed": 0, "swallowed": 0}
    seen_keys = set()
    for line in (text or "").splitlines():
        if "\t" not in line:
            continue
        stats["lines"] += 1
        ts, cmd = line.split("\t", 1)
        m = re.search(r'--user-data-dir=(?:"([^"]+)"|([^\s"]+))', cmd)
        if not m:
            continue
        stats["with_udd"] += 1
        d = (m.group(1) or m.group(2) or "").strip().strip('"')
        if not d:
            continue
        key = os.path.normcase(os.path.normpath(d))
        seen_keys.add(key)
        try:
            started = dt.datetime.strptime(ts.strip()[:14], "%Y%m%d%H%M%S")
        except ValueError:
            stats["swallowed"] += 1
            continue
        stats["parsed"] += 1
        # 同一 user-data-dir 可能有多个进程（主进程 + 渲染进程），取**最早**那个：
        # 要判的是「这个 profile 被占了多久」，取最晚会把长跑实例误判成刚起的新实例。
        if key not in out or started < out[key]:
            out[key] = started
    stats["distinct_udd"] = len(seen_keys)
    return out, stats


def chrome_instance_started():
    """正在运行的 chrome 进程 → {user-data-dir: 启动时刻(datetime)}（取不到则空字典）。

    为什么需要：`busy_info` 的让路判据原本只问「有没有进程占着」，不问占多久 —— 于是某个
    忘了回收的实例挂 30 小时，A 段就陪着让路 4 晚。要区分「正在发布」和「挂着不走」，
    必须知道实例**什么时候起的**。

    取的是 Win32_Process.CreationDate，由 PS 端格式化成 `yyyyMMddHHmmss`（**必须显式给格式串**：
    裸 `.ToString()` 出的是本机区域格式，见 `parse_chrome_started_lines` 的取证）。
    取不到（PowerShell 不可用 / 格式变了）一律返回空 ⇒ 调用方按「探测不到」退回让路，
    保守方向不变；但格式变了这次会在报告里响一行 ⚠，不再静默。
    """
    ps = ('[Console]::OutputEncoding=[Text.Encoding]::UTF8;'
          'Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | '
          'ForEach-Object { $_.CreationDate.ToString("yyyyMMddHHmmss") + "`t" + $_.CommandLine }')
    raw = subprocess.run(["powershell", "-NoProfile", "-Command", ps],
                         capture_output=True, timeout=60).stdout or b""
    text = raw.decode("utf-8", errors="replace")
    started, stats = parse_chrome_started_lines(text)
    CHROME_STARTED_STATS.clear()
    CHROME_STARTED_STATS.update(stats)
    CHROME_STARTED_AT.clear()
    CHROME_STARTED_AT.update(started)
    return started


def chrome_instance_pages(port_probe=None, timeout_s=4):
    """{normcase(user-data-dir): [该实例里 http(s) 页面的 URL...]}，供残留告警把「停在哪一页」带出来。

    只在**本轮确有平台被让路**时才调用（一次 PowerShell ＋ 每端口一次 `/json/list`，几秒内）。
    返回 None ＝ 探测没成（PowerShell 不可用/没拿到任何带 CDP 端口的进程）；返回空 dict ＝
    查到了、但那些实例确实没有工作页。两种情况在告警文本里分开写，**不许混成「没问题」**。
    ⚠ 页面信息只是标注：判残留靠「无锁＋心跳过期＋占用时长」三条硬证据，不靠 URL 名单。
    """
    ps = ('Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | '
          'ForEach-Object { $_.CommandLine }')
    try:
        raw = subprocess.run(["powershell", "-NoProfile", "-Command", ps],
                             capture_output=True, timeout=60).stdout or b""
        text = raw.decode("utf-8", errors="replace")
    except Exception:
        return None
    out, seen = {}, set()
    for cmd in text.splitlines():
        if "--remote-debugging-port=" not in (cmd or ""):
            continue
        port = re.search(r"--remote-debugging-port=(\d+)", cmd)
        udd = re.search(r'--user-data-dir=(?:"([^"]+)"|([^\s"]+))', cmd or "")
        if not port or not udd:
            continue
        d = os.path.normcase(os.path.normpath((udd.group(1) or udd.group(2) or "").strip().strip('"')))
        if not d or (d, port.group(1)) in seen:
            continue
        seen.add((d, port.group(1)))
        try:
            with urllib.request.urlopen("http://127.0.0.1:%s/json/list" % port.group(1),
                                        timeout=timeout_s) as resp:
                pages = json.loads(resp.read().decode("utf-8", errors="replace"))
        except Exception:
            continue
        urls = [p.get("url") or "" for p in pages if p.get("type") == "page"]
        urls = [u for u in urls if u.startswith("http")]
        out.setdefault(d, []).extend(urls)
    return out or {}


def path_under(p, prefix):
    """p 是否等于 prefix 或落在 prefix 之下（大小写不敏感、分隔符归一）。"""
    p = os.path.normcase(os.path.normpath(str(p)))
    prefix = os.path.normcase(os.path.normpath(str(prefix)))
    return p == prefix or p.startswith(prefix + os.sep)


def dir_under_profiles(d):
    """该 user-data-dir 是否落在 publish-pipeline\\profiles 下。

    单独抽出来是为了可测：必须认得出我们自己的实例、也必须不认 GEO 官网那个
    .workbuddy/chrome-profile-geo（否则 A 段会被无关实例永久挡住）。
    """
    return path_under(d, PROFILES)


def dir_under_our_profile(d):
    """该 user-data-dir 属于「我们的」哪个 profile 根？不属于则返回 None。

    0916 扩：A 段的扫描范围已含 `extra_profile_roots()`（`临时文件\\bjh-prof` 这类），
    忙判必须同步跟上——否则会把**正在用的**那个实例的缓存删掉。
    单独抽成函数是为了可测（见 test_tidy_busy_gate.py 的正例）。
    """
    if dir_under_profiles(d):
        return PROFILES
    for er in extra_profile_roots():
        if path_under(d, er):
            return er
    return None


def busy_info(hold_longrun=True):
    """谁在占用 —— 只有「真的在动我们这套 profile」才让路，且精确到 (企业, 平台)。

    ⚠ 两条都不许退：
    ①判据必须钉在 user-data-dir 上，不能用「有任意 chrome 在跑」或「9222 在监听」——
      9222 是 GEO 官网的 headless 实例（profile 在 .workbuddy/chrome-profile-geo），与我们无关，
      粗判会让 A 段在正常工作日永远跑不到（0913 实测连续两晚被误跳过）。
    ②必须按 (企业, 平台) 粒度让路，不能「一个实例在跑就全跳过」——0912/0913 两晚视频号正在发布，
      结果 269 个缓存目录一个没清、整晚颗粒无收；各 profile 目录之间没有共享状态，
      清别家的缓存不会打断正在跑的那家。

    返回 (reasons, notes, skip_prefixes, skip_all, longrun)：
      reasons        给用户看的「谁在占用」
      notes          残锁等「看了但放行」的说明
      skip_prefixes  要从 A 段里排除的目录前缀（profiles\\<企业>\\<平台>）
      skip_all       探测不到进程状态时为 True —— 此时整段让路（保守兜底）
      longrun        1009 新增：{企业/平台: (标签, 连续占用分钟)}，装的是「>3 小时」那批长跑实例。
                     默认也进 prefixes（1208 起只报黄、不动缓存）；`hold_longrun=False` 时只报告、
                     不进 prefixes（`--clean-longrun` 显式清）。始终交给 main 的「疑似残留实例」探测。
    """
    reasons, notes, prefixes = [], [], []
    # 1009：连续占用 >HOLD_YIELD_MAX_MIN 的实例记在这里 —— {企业/平台: (标签, 连续占用分钟)}。
    #   它们**不让路**（0920 授权），但形态正是「没人管的窗口」⇒ 交给 main 的「疑似残留实例」
    #   探测器（**只报告**：既不参与让路判据，也绝不写进台账 a_held_by）。
    longrun = {}
    skip_all = False

    # 0920：实例的**启动时刻**（判定长跑实例用，取不到就当探测不到、退回让路）
    try:
        started_map = chrome_instance_started()
    except Exception:
        started_map = {}
    # 0928：解析「吞掉过行」＝ PS 输出格式又漂了 ⇒ 长跑安全阀会静默失效。当年坏就坏在
    # `except Exception: continue` 逐行吞、报告里一个字都没提，连坏四晚没人知道 —— 这行就是那道响。
    if CHROME_STARTED_STATS.get("with_udd") and CHROME_STARTED_STATS.get("swallowed"):
        notes.append("⚠ chrome 实例启动时刻解析吞掉 %d/%d 行 —— 长跑让路安全阀（>3 小时不再让路）"
                     "本轮不可信，去查 parse_chrome_started_lines 的日期格式"
                     % (CHROME_STARTED_STATS["swallowed"], CHROME_STARTED_STATS["lines"]))

    try:
        for d in chrome_user_data_dirs():
            owner = dir_under_our_profile(d)
            if owner is None:
                continue
            if owner == PROFILES:
                rel = os.path.relpath(os.path.normpath(d), os.path.normpath(str(PROFILES)))
                label = "profiles\\" + rel
            else:
                # 工作空间内、profiles 之外的 profile（如 临时文件\bjh-prof）
                label = os.path.relpath(os.path.normpath(d), os.path.normpath(str(ROOT)))
            # 长跑实例（阈值 HOLD_YIELD_MAX_MIN=180 分钟）：
            # 半夜 0 点本不该有发布在跑，占着超过 3 小时的大概率是没被 idle-close 回收的残留实例。
            # ⚠ 1208 用户改判：默认**也让路、不动它的缓存**（只报黄），确实要清加 --clean-longrun。
            # 真在发布的那几种情况由下面「未过期的发布锁 / 1 小时内 .publishing 心跳」继续兜住。
            st = started_map.get(os.path.normcase(os.path.normpath(d)))
            if st is not None:
                age_min = (dt.datetime.now() - st).total_seconds() / 60
                if age_min > HOLD_YIELD_MAX_MIN:
                    if hold_longrun:
                        notes.append(f"长跑实例默认让路 {label}（已连续占用 {int(age_min / 60)} 小时"
                                     f" > {HOLD_YIELD_MAX_MIN // 60} 小时）—— 确实要清加 --clean-longrun")
                        prefixes.append(d)
                    else:
                        notes.append(f"长跑实例照清 {label}（已连续占用 {int(age_min / 60)} 小时"
                                     f" > {HOLD_YIELD_MAX_MIN // 60} 小时）—— --clean-longrun 显式放行")
                    # 1009：不让路 ≠ 不探测。把键交给「疑似残留实例」探测器（**只报告**，
                    #   让路判据仍由本函数的 prefixes 决定；1208 起默认让路 ⇒ 长跑键随 prefixes
                    #   间接进台账 a_held_by，`--clean-longrun` 轮次不进）。
                    #   只收 profiles 下的 企业/平台 —— profiles 之外的 profile 根（临时文件\bjh-prof
                    #   这类）折不出这个口径，喂进去只会算错体量、判不成残留。
                    if owner == PROFILES:
                        key = held_platform_key(d, PROFILES)
                        if key:
                            longrun[key] = (label, age_min)
                    continue
            reasons.append("实例在用 " + label)
            prefixes.append(d)
    except Exception as e:
        # 探测不了就整段让路 —— 宁可少清一次，也不能删到正在发布的缓存
        reasons.append(f"无法确认 chrome 进程状态（整段保守让路）: {e}")
        skip_all = True

    lockdir = PIPELINE / "auth-state" / "locks"
    if lockdir.is_dir():
        now_ms = time.time() * 1000
        for lk in sorted(lockdir.glob("*.lock")):
            try:
                age_ms = now_ms - lk.stat().st_mtime * 1000
            except OSError:
                continue
            meta = {}
            try:
                meta = json.loads(lk.read_text(encoding="utf-8", errors="replace"))
            except Exception:
                pass
            pid = meta.get("pid")
            if lock_is_stale(meta, age_ms):
                notes.append(f"忽略残锁 {lk.name}（{int(age_ms / 60000)} 分钟未续期"
                             + ("，持有进程已退出" if pid and not pid_alive(pid) else "") + "）")
                continue
            ent, plat = meta.get("ent"), meta.get("platform")
            reasons.append(f"发布锁 {lk.name}（{int(age_ms / 60000)} 分钟前续期，持有中）")
            if ent and plat:
                prefixes.append(PROFILES / str(ent) / str(plat))

    for hb in list(PROFILES.glob("*/*/.publishing")) + list(PROFILES.glob("*/.publishing")):
        try:
            age = time.time() - hb.stat().st_mtime
        except OSError:
            continue
        if age * 1000 < HEARTBEAT_TTL_MS:
            rel = os.path.relpath(str(hb.parent), os.path.normpath(str(PROFILES)))
            reasons.append(f"发布心跳 profiles\\{rel}（{int(age / 60)} 分钟前，15 分钟内才算在发）")
            prefixes.append(hb.parent)
    # 去重：一个平台可能同时命中多个 chrome 进程（同一 user-data-dir），且大小写可能不一致
    uniq = sorted({os.path.normcase(os.path.normpath(str(p))) for p in prefixes})
    return sorted(set(reasons)), sorted(set(notes)), uniq, skip_all, longrun


def is_sw_cache_path(p) -> bool:
    """是否落在 `Service Worker\\CacheStorage` 的**内容**之下（A2 段唯一的放行口）。

    ⚠ 三条边界，改这里前先看 test_tidy_guard.py 第 2 节的断言：
      ①`CacheStorage` 目录本身不放行（只删它里面的文件，不整目录清空）；
      ②`Service Worker` 目录本身不放行（含 SW 注册信息，删了会注销站点 SW）；
      ③必须 `Service Worker` 与 `CacheStorage` 两级相邻，别处同名目录不算。
    """
    parts = Path(p).parts
    if Path(p).name == SW_CACHE_DIR:
        return False
    for i, part in enumerate(parts):
        if part.startswith(SW_PARENT_PREFIX) and i + 1 < len(parts) and parts[i + 1] == SW_CACHE_DIR:
            return True
    return False


def guard(p: Path, allow_profile_cache=False, allow_archive_purge=False):
    rp = Path(p).resolve()
    base = ROOT.resolve()
    if rp != base and base not in rp.parents:
        raise RuntimeError(f"越界路径，拒绝删除: {rp}")
    if rp == base:
        raise RuntimeError("拒绝删除工作空间根目录")
    if rp.name in PROTECTED_NAMES:
        raise RuntimeError(f"受保护文件名，拒绝删除: {rp}")
    parts = set(rp.parts)
    hit = parts & PROTECTED_PARTS
    # 0918：_archive 清除的专用放行口 —— 只放行「_archive 之下」的路径（根本身与越界仍拒绝），
    # 且 PROTECTED_NAMES 在上面依旧生效（归档的断点/配置备份不按年龄清）。
    # ⚠ 旗子只允许 purge_archive 用；其它调用点不带旗，_archive 仍然是「绝不触碰」。
    if allow_archive_purge and hit == {"_archive"}:
        if rp == ARCHIVE.resolve():
            raise RuntimeError("拒绝清除 _archive 根本身")
        return rp
    if allow_profile_cache and hit == {"profiles"}:
        if rp.name in PROFILE_CACHE_ALLOW:
            return rp
        if is_sw_cache_path(rp):
            return rp          # A2 段：Service Worker\CacheStorage 之下的内容
        raise RuntimeError(f"profiles 内非白名单缓存目录，拒绝删除: {rp}")
    if hit:
        raise RuntimeError(f"受保护路径，拒绝删除: {rp}（命中 {sorted(hit)}）")
    if "产物库" in parts and "_preview" not in parts:
        raise RuntimeError(f"产物库正式产物，拒绝删除: {rp}")
    return rp


def rm(p: Path, allow_profile_cache=False, allow_archive_purge=False) -> int:
    """删除文件或目录，返回释放字节数（失败记 0 并打印）。"""
    try:
        rp = guard(p, allow_profile_cache=allow_profile_cache,
                   allow_archive_purge=allow_archive_purge)
    except RuntimeError as e:
        print(f"   ⛔ {e}")
        return 0
    size = p.stat().st_size if p.is_file() else dir_size(p)
    try:
        if p.is_file():
            p.unlink()
        else:
            shutil.rmtree(p, ignore_errors=False)
        return size
    except OSError as e:
        print(f"   ⚠ 删除失败（占用？）: {p} — {e}")
        return 0


def prune_empty(d: Path, keep=frozenset()):
    for root, dirs, files in os.walk(d, topdown=False):
        for name in dirs:
            sub = Path(root) / name
            if sub.name in keep:
                continue
            try:
                if not any(sub.iterdir()):
                    sub.rmdir()
            except OSError:
                pass


# ---------------------------------------------------------------- 各分级

def clean_profile_caches(apply, skip_prefixes=(), skip_all=False):
    """清 profiles 下的 Chrome 缓存目录。

    只跳过「正在被用的那几个 (企业, 平台)」——其余平台照清，不搞一票否决。

    返回 (命中目录数, 释放/可释放字节, 让路目录数, 让路字节, 让路体积按平台折算)。
    最后一个给运行台账用：光记「让路 18 个 / 121.4 MB」看不出是**谁**被让路，
    而某个平台每晚 0 点都在发布时它会被永久让路、缓存只涨不清（0917 补）。
    """
    # 0916：扫描范围从「只 PROFILES」扩到「PROFILES + 工作空间内其它 chrome profile」
    # （后者见 extra_profile_roots；`临时文件\bjh-prof`/`cdp-prof` 那 217 MB 原先完全够不到）
    roots = [r for r in [PROFILES] + extra_profile_roots() if r.is_dir()]
    if not roots:
        return 0, 0, 0, 0, {}
    found, held = [], []
    for base in roots:
        for root, dirs, _files in os.walk(base):
            for d in list(dirs):
                if d in CACHE_DIRS or d in COMPONENT_CACHE_DIRS:
                    p = Path(root) / d
                    dirs.remove(d)
                    s = dir_size(p)
                    if skip_all or any(path_under(p, pre) for pre in skip_prefixes):
                        held.append((p, s))
                    else:
                        found.append((p, s))
    held_size = sum(s for _p, s in held)

    if found:
        total = sum(s for _p, s in found)
        print(f"  命中 {len(found)} 个缓存目录，共 {fmt(total)}")
        for p, s in sorted(found, key=lambda x: -x[1])[:8]:
            print(f"    {fmt(s):>10}  {p.relative_to(ROOT)}")
        if len(found) > 8:
            print(f"    …另有 {len(found) - 8} 个较小的")
    if held:
        print(f"  ⏭ 让路跳过 {len(held)} 个（{fmt(held_size)}）—— 这些 (企业, 平台) 正在用：")
        for p, s in sorted(held, key=lambda x: -x[1])[:3]:
            print(f"    {fmt(s):>10}  {p.relative_to(ROOT)}")

    freed = 0
    if apply:
        for p, _s in found:
            freed += rm(p, allow_profile_cache=True)
    return (len(found), (freed if apply else sum(s for _p, s in found)),
            len(held), held_size, merge_held_by({}, held))


def clean_client_tool_scratch(apply, days):
    """客户端工具 scratch：只删够龄文件，目录本身留着。返回 (文件数, 字节, 存在的目录数)。

    为什么要单列一段：这两处每天会新增几 MB 截图/快照，既不属于 临时文件/（不在那里）、
    也不属于 profiles 缓存（A 段够不着），不处理就是「只增不减」。判据只认 CLIENT_TOOL_SCRATCH。
    """
    cutoff = time.time() - max(1, int(days)) * 86400
    n = sz = dirs_present = 0
    for rel in CLIENT_TOOL_SCRATCH:
        base = ROOT / rel
        if not base.is_dir():
            continue
        dirs_present += 1
        for p in sorted(base.rglob('*')):
            if not p.is_file():
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            if st.st_mtime >= cutoff:
                continue
            n += 1
            sz += st.st_size
            if apply:
                try:
                    p.unlink()
                except OSError:
                    pass
        if apply:
            for d in sorted([x for x in base.rglob('*') if x.is_dir()], key=lambda x: -len(x.parts)):
                try:
                    d.rmdir()
                except OSError:
                    pass
    return n, sz, dirs_present


def clean_sw_caches(apply, cutoff_ts, skip_prefixes=(), skip_all=False):
    """A2 段：清 profiles 下 `Service Worker\\CacheStorage` 里**超过保留期**的内容。

    0917 实测 5 个 CacheStorage 共 241.7 MB（示例企业B百家号 113.6 / 示例企业A百家号 70.2 /
    示例企业A头条 36.6 / 示例企业B头条 21.3），是唯一还没碰的大块可再生产物。
    当初没碰是担心 SW 里可能藏登录态，所以口径收紧成两条：
      ①只清 `CacheStorage` 里的**文件**——`Service Worker` 本体（SW 注册信息 /
        ScriptCache）与 `CacheStorage` 目录本身都不动，删了会注销站点 SW；
      ②按 `--sw-days`（默认 3 天）只删够龄的文件，不整目录清空（够龄=不再被复用）。
    让路粒度与 A 段一致：(企业, 平台) 在用的那个让路，其余照清。
    """
    roots = [r for r in [PROFILES] + extra_profile_roots() if r.is_dir()]
    if not roots:
        return 0, 0, 0, 0, {}
    victims, held = [], []
    for base in roots:
        for root, dirs, _files in os.walk(base):
            for d in list(dirs):
                if not (d == SW_CACHE_DIR and Path(root).name.startswith(SW_PARENT_PREFIX)):
                    continue
                p = Path(root) / d
                dirs.remove(d)
                busy = skip_all or any(path_under(p, pre) for pre in skip_prefixes)
                n = sz = 0
                for r2, _d2, files2 in os.walk(p):
                    for f in files2:
                        fp = Path(r2) / f
                        try:
                            st = fp.stat()
                        except OSError:
                            continue
                        if st.st_mtime >= cutoff_ts:
                            continue
                        n += 1
                        sz += st.st_size
                        if not busy:
                            victims.append(fp)
                if busy:
                    held.append((p, sz))

    held_size = sum(s for _p, s in held)
    total = 0
    freed = 0
    for fp in victims:
        try:
            total += fp.stat().st_size
        except OSError:
            pass
    if victims:
        print(f"  命中 CacheStorage 里 {len(victims)} 个够龄文件，共 {fmt(total)}")
        for p, _s in sorted(held, key=lambda x: -x[1])[:3]:
            print(f"    （其中 {p.relative_to(ROOT)} 体量 {fmt(dir_size(p))}）")
    if held:
        print(f"  ⏭ 让路跳过 {len(held)} 个 CacheStorage（{fmt(held_size)} 够龄内容）"
              f"—— 这些 (企业, 平台) 正在用：")
        for p, s in sorted(held, key=lambda x: -x[1])[:3]:
            print(f"    {fmt(s):>10}  {p.relative_to(ROOT)}")
    if apply:
        for fp in victims:
            freed += rm(fp, allow_profile_cache=True)
    return (len(victims), (freed if apply else total), len(held), held_size,
            merge_held_by({}, held))


def regen_extra_candidates(root=None, exclude=None):
    """`临时文件/` 之外的可再生渲染中间物目录（1009 扩面；判据仍是同一个 `REGEN_DIR_RE`）。

    只**找**不删；唯一消费方是 `clean_regen_dirs()`——年龄判据与 `examined` 计数都留在那一函数里，
    免得「什么算 B 段」出现第二份正文。
    剪枝按**部件名**（与 `guard()` 同法）：路径任何一段命中排除名单就整棵不进；命中的同名目录
    也不再往下走（整棵就是一个缓存单位，与 `find_preview_dirs()` 口径一致）。
    ⚠ `exclude` 用 `is not None` 判缺省，不用 `or`——传空集就是「什么都不排」，
      若按假值回退到 `REGEN_EXTRA_SKIP`，测试里想验「不设防」就永远验不到。
    """
    base = Path(root or ROOT)
    skip = frozenset(exclude if exclude is not None else REGEN_EXTRA_SKIP)
    out = []
    for dirpath, dirnames, _files in os.walk(base, onerror=note_walk_error):
        dirnames[:] = [d for d in dirnames if d not in skip]
        for d in list(dirnames):
            if REGEN_DIR_RE.match(d):
                out.append(Path(dirpath) / d)
                dirnames.remove(d)
    return out


def clean_regen_dirs(apply, cutoff_ts, stats=None, root_override=None):
    """B 段：可再生渲染中间物。三条扫描路共用**同一个内层处理函数** `take()`。

    `stats["examined"]`（可选出参）＝扫到的可再生中间物文件数，**不计年龄**。
    这一项是 F5 ③「扫描面变窄」的输入：目录名正则或产物库预览目录的查找一旦写窄，
    `n` 与 `examined` 会同时塌成 0，而报告上与「今晚本来就没有」无法区分。
    ⚠ 为什么用可选出参而不是改返回值：返回值是 (个数, 字节)，改元数会牵动既有调用点与
    回归测试；出参只多不少，默认 None 时行为与从前逐字节相同。

    1009 起三条路（原先只有 ①③，仓库他处的 `__pycache__` 按构造永远进不来）：
      ① `<根>/临时文件/` 下的同名目录（原有扫描根，判据逐字沿用）；
      ② 仓库他处的同名目录＝`regen_extra_candidates(root=…)`，边界＝`REGEN_EXTRA_SKIP`
         （名单里含 `临时文件`/`产物库` ⇒ 与 ①③ 不双计；含 `.agents` ⇒ 不踩 junction 双计）；
      ③ `<根>/产物库/**` 里 `REGEN_DIR_RE` 同名目录＝`find_preview_dirs(root=…)`。
    `root_override` 只给回归测试用（在合成树上跑同一份判据）；缺省 None＝真工作空间。
    ⚠ `seen += 1` 早于任何 `if apply:` 删除分支（0920 不变量：否则「今晚把它清干净了」会让自己
      当晚变成「扫描面归零」、凭空生出一条告警）——这一处计数只在 `take()` 里写一次，三路都走它。
    ⚠ `guard()` 仍是唯一删除闸，本次一字未放宽（扩的是「去哪儿找」，不是「能删什么」）。
    ⚠ 原先 `TMP` 不存在就整段 `return 0, 0`：扩面后不能这么短路（仓库他处照样有候选），
      改成「①这一路跳过、②③照走」。
    """
    if stats is not None:
        stats["examined"] = 0
    base = Path(root_override) if root_override else ROOT
    tmp_base = base / "临时文件"
    n = 0
    sz = 0
    seen = 0

    def take(p):
        """一个可再生目录：先计数（不计年龄）→ 判龄 → 只有 apply 才真删。"""
        nonlocal n, sz, seen
        for f in p.rglob("*"):
            if not f.is_file():
                continue
            seen += 1
            try:
                if f.stat().st_mtime >= cutoff_ts:
                    continue
                s = f.stat().st_size
            except OSError:
                continue
            n += 1
            sz += s
            if apply:
                try:
                    guard(f)
                    f.unlink()
                except (OSError, RuntimeError) as e:
                    print(f"   ⚠ 跳过 {f}: {e}")
                    sz -= s
                    n -= 1
        if apply:
            prune_empty(p)

    # ① 原有扫描根：临时文件/ 下的同名目录
    if tmp_base.is_dir():
        for root, dirs, _files in os.walk(tmp_base, onerror=note_walk_error):
            for d in list(dirs):
                if not REGEN_DIR_RE.match(d):
                    continue
                p = Path(root) / d
                dirs.remove(d)
                take(p)
    # ② 1009 扩面：仓库他处的同名目录（边界见 REGEN_EXTRA_SKIP 的来历注释）
    for p in regen_extra_candidates(root=base):
        take(p)
    # ③ 产物库 下所有 REGEN_DIR_RE 同名目录（含嵌套层，见 find_preview_dirs 的说明）
    for pv in find_preview_dirs(root=root_override):
        take(pv)
    if stats is not None:
        stats["examined"] = seen
    return n, sz


def clean_loose_temp(apply, cutoff_ts, stats=None):
    """一次性临时物：临时文件/ 与 out/ 下的截图、日志等。

    只清截图/日志类扩展名，.py/.js/.md/.json/.docx 等一律不动
    （AGENTS.md 把 临时文件/ 下不少脚本当可复用生成器）。
    `stats["examined"]`（可选出参）＝**扩展名对得上**的文件数，不计年龄（F5 ③ 的输入）：
    `TRASH_EXTS` 或 skip 列表一旦写错，唯一的表现就是「今晚 0 个」，与真没有长得一样。
    """
    if stats is not None:
        stats["examined"] = 0
    skip_dirs = {".git", "node_modules", "runtime", "chrome-win64", "_archive",
                 "profiles", "auth-state", "lib", "scripts", "platforms",
                 "research", "auth-manager", "input", "out", "_polish_hand"}
    jobs = [
        (TMP, TRASH_EXTS, skip_dirs | {"_polish_hand"}),
        (OUT, {".png", ".jpg", ".jpeg", ".log"}, {"shrink"}),
    ]
    n = 0
    sz = 0
    seen = 0
    victims = []
    for root_dir, exts, skip in jobs:
        if not root_dir.is_dir():
            continue
        for root, dirs, files in os.walk(root_dir, onerror=note_walk_error):
            dirs[:] = [d for d in dirs if d not in skip]
            for f in files:
                p = Path(root) / f
                if p.name.startswith(".") or p.suffix.lower() not in exts:
                    continue
                if "_polish_hand" in p.parts:
                    continue
                seen += 1
                try:
                    if p.stat().st_mtime >= cutoff_ts:
                        continue
                    victims.append((p, p.stat().st_size))
                except OSError:
                    continue
    # 工作空间根与 pipeline 根的日志（server.log 之类），只扫一层
    for root_dir in (ROOT, PIPELINE):
        for p in root_dir.glob("*.log"):
            seen += 1
            try:
                if p.stat().st_mtime < cutoff_ts:
                    victims.append((p, p.stat().st_size))
            except OSError:
                continue
    for p, s in victims:
        n += 1
        sz += s
        if apply:
            try:
                guard(p)
                p.unlink()
            except (OSError, RuntimeError) as e:
                print(f"   ⚠ 跳过 {p}: {e}")
                sz -= s
                n -= 1
    if stats is not None:
        stats["examined"] = seen
    return n, sz


def archive_pipeline_junk(apply, cutoff_ts, stamp):
    """pipeline 根的调试残留归档到 _archive/（不删，可回滚）。"""
    moved = []
    dest = ARCHIVE / f"tidy-{stamp}" / "pipeline-root"
    for p in sorted(PIPELINE.iterdir()):
        if not p.is_file() or p.name in KEEP_PIPELINE_FILES:
            continue
        if not any(r.search(p.name) for r in JUNK_FILE_RES):
            continue
        try:
            if p.stat().st_mtime >= cutoff_ts:
                continue
        except OSError:
            continue
        moved.append(p)
    if not moved:
        return []
    print(f"  归档 {len(moved)} 个调试残留 → {dest.relative_to(ROOT)}")
    for p in moved:
        print(f"    {p.name}")
    if apply:
        dest.mkdir(parents=True, exist_ok=True)
        for p in moved:
            try:
                shutil.move(str(p), str(dest / p.name))
            except OSError as e:
                print(f"   ⚠ 归档失败 {p}: {e}")
    return moved


def archive_script_candidates(days, root=None, keep_names=None, stats=None):
    """`临时文件/` 下 ≥days 天未动、**且未被规则文档/skill 点名**的脚本文件。

    两条判据缺一不可（0917 定）：纯年龄分不出「可复用生成器」与「一次性脚本」——
    实测 7 天档 120 个里就混着被 AGENTS.md 当生成器点名的 `gen_example_b_geo_list_0909.py`。
    返回 (候选列表, 因被文档点名而保留的个数)。

    `root` / `keep_names` 可覆盖，供回归测试用合成目录验证判据（见 test_tidy_guard.py 第 5 节）。
    `stats["examined"]`（可选出参）＝ `SCRIPT_EXTS` 对得上的文件数，**不计年龄、不计点名**
    （F5 ③ 的输入：`SCRIPT_EXTS` 或 `_polish_hand` 排除一旦写错，表现同样只是「今晚 0 个」）。
    """
    if stats is not None:
        stats["examined"] = 0
    if days <= 0:
        return [], 0
    root = Path(root) if root is not None else TMP
    keep = documented_script_names() if keep_names is None else set(keep_names)
    if not root.is_dir():
        return [], 0
    cutoff = time.time() - days * 86400
    cand, kept = [], 0
    seen = 0
    for dirpath, dirs, files in os.walk(root, onerror=note_walk_error):
        dirs[:] = [d for d in dirs if d != "_polish_hand"]     # 活跃账本不碰
        for f in files:
            p = Path(dirpath) / f
            if p.name.startswith(".") or p.suffix.lower() not in SCRIPT_EXTS:
                continue
            seen += 1
            try:
                st = p.stat()
            except OSError:
                continue
            if st.st_mtime >= cutoff:
                continue
            if p.name in keep:
                kept += 1
                continue
            cand.append(p)
    if stats is not None:
        stats["examined"] = seen
    return cand, kept


def archive_stale_scripts(apply, days, stamp, stats=None):
    """把 临时文件/ 下 ≥days 天未动、且未被规则文档/skill 点名的脚本归档到
    `_archive\\tidy-<日期>\\temp-scripts\\`。

    ⚠ 是「归档」不是「删」：AGENTS.md 多处把 临时文件/ 下的脚本当可复用生成器
    （`_typo_check.py`、`koubo_gen_0911.py` 等），所以只搬走、并留一张 _归档清单.txt，
    随时可按名搬回。**被规则文档/skill 点名的脚本一概不搬**——那类文件是「资产」，
    年龄再老也不能按年龄扫走（判据见 archive_script_candidates）。
    days<=0 表示只统计不搬（默认值，得显式 --archive-scripts-days 才动手）。
    返回 (搬走的列表, 字节数, 因被文档点名而保留的个数)。
    `stats` 原样透传给 `archive_script_candidates`（F5 ③ 的 `examined` 出参）。
    """
    if days <= 0:
        if stats is not None:
            stats["examined"] = 0
        return [], 0, 0
    moved, kept = archive_script_candidates(days, stats=stats)
    if not moved:
        if kept:
            print(f"  0 个够龄可归档（另有 {kept} 个够龄但被规则文档/skill 点名，已保留）")
        return [], 0, kept
    size = 0
    for p in moved:
        try:
            size += p.stat().st_size
        except OSError:
            pass
    dest = ARCHIVE / f"tidy-{stamp}" / "temp-scripts"
    print(f"  归档 {len(moved)} 个 ≥{days} 天未动的脚本（{fmt(size)}）→ {dest.relative_to(ROOT)}")
    # ⚠ 下面列的名字是**已归档**的样本；1013 曾把它们读成「被点名保留」的清单，据此提了一条不存在的
    #   缺陷（1014 取证：真点名面 322 个名字里 `_tidy_` 前缀 0 个）。所以「保留 N 个」那句挪到样本
    #   之后、且只报计数——两条挨着又都像是名单，就是这次误读的根因。
    for p in sorted(moved, key=lambda x: x.name)[:5]:
        print(f"    {p.name}")
    if len(moved) > 5:
        print(f"    …另有 {len(moved) - 5} 个（完整清单见该目录下 _归档清单.txt）")
    if kept:
        print(f"  另有 {kept} 个够龄脚本被规则文档/skill 点名，本晚**不搬**（只报计数；"
              f"上面列的是已归档的样本，不是这份名单）")
    if apply:
        dest.mkdir(parents=True, exist_ok=True)
        names = []
        for p in moved:
            target = dest / p.name
            if target.exists():                                # 同日重名：加后缀，绝不覆盖
                target = dest / (p.stem + "__" + str(int(time.time())) + p.suffix)
            try:
                shutil.move(str(p), str(target))
                # 0918：touch 归档件 —— 给「二段保留期」：临时文件 7 天 → _archive 再 7 天。
                # 不 touch 的话，搬进来的老文件按原 mtime 立刻满足 _archive 的清除阈值，
                # 归档就只剩一夜的恢复窗（二段保留名存实亡）。
                os.utime(target)
                names.append(p.name)
            except OSError as e:
                print(f"   ⚠ 归档失败 {p.name}: {e}")
        try:
            (dest / "_归档清单.txt").write_text(
                "\n".join(sorted(names)), encoding="utf-8")
        except OSError as e:
            print(f"   ⚠ 清单写入失败: {e}")
    return moved, size, kept


def purge_archive(apply, days, stats=None):
    """`_archive/` 里 ≥days 天未动的条目清除（0918 用户定的第二段保留期）。

    ⚠ 引用保护宁滥勿缺：`.gitignore` 明确排除 `_archive/`（git 里 0 个文件），
    这里清掉的东西**没有 git 历史可回滚**；而 AGENTS.md/记忆里写着一批回滚指引
    （`derived-style-book-retired-20260918/`、`memory-backup-20260915/` 等；⚠ 1009 起这份语料不含
    按日期的历史日志——「只在当日日志里写过一次」的路径不再算保护，判据见 `archive_ref_corpus_paths`），
    清了会让指引变死链 ⇒ `archive_item_protected()` 命中的**一律保留**并在报告里点名
    （用户要清就改文档引用或手动删）。`PROTECTED_NAMES`（progress.json 等）也照旧生效。
    返回 (清除个数, 释放字节, 引用保护个数, guard 结构性拒删个数)。
    `stats["examined"]`（可选出参）＝ `_archive/` 下走到的文件数，**不计年龄**
    （F5 ③ 的输入：`ARCHIVE` 路径或 `ARCHIVE_PURGE_ALLOW` 一旦写错，表现只是「今晚 0 个」，
    而 0920 那晚真值是 880 个够龄条目 —— 归零与「真的没有」必须能分辨）。
    """
    if stats is not None:
        stats["examined"] = 0
    if not ARCHIVE.is_dir() or days <= 0:
        return 0, 0, 0, 0
    blob = archive_ref_blob()
    del PROTECT_EXPIRED[:]
    cutoff = time.time() - days * 86400
    victims, protected = [], []
    seen = 0
    for root, _dirs, files in os.walk(ARCHIVE, onerror=note_walk_error):
        for f in files:
            p = Path(root) / f
            seen += 1
            try:
                if p.stat().st_mtime >= cutoff:
                    continue
            except OSError:
                continue
            try:
                rel = "/".join(p.resolve().relative_to(ARCHIVE.resolve()).parts)
            except ValueError:
                continue
            # 引用保护优先；回收区按用户 0918 的确认显式豁免（见 ARCHIVE_PURGE_ALLOW）
            if archive_item_protected(p, blob) and not rel.startswith(ARCHIVE_PURGE_ALLOW):
                protected.append(p)
                continue
            victims.append(p)
    if stats is not None:
        stats["examined"] = seen
    if not victims and not protected:
        return 0, 0, 0, 0
    # 1014（用户授权的第③项）：`guard()` 结构性摁住的那批（progress.json / runtime / zcode-backup 等）
    # 与「引用保护」是**两道不同的闸**，它们永远不会被自动清。从前每晚逐条打 ⛔（1013 实测约 20 行
    # 一字不变的噪音），而 F5 自己定的口径是「稳定态晚晚复读＝没人看的告警洪水」⇒ 这里照同一口径
    # 折叠成按顶层分组的一行，逐条明细交给常驻报表器 `工具脚本/tidy_archive_overdue.py`。
    # ⚠ 只折叠**打印**，计数一个都不丢：拒删条数进台账 `gated`，报告里带总体积与样例。
    deletable, blocked = [], {}
    for p in victims:
        msg = None
        try:
            guard(p, allow_archive_purge=True)
        except RuntimeError as e:
            msg = str(e)
        if msg is None:
            deletable.append(p)
            continue
        try:
            parts = p.resolve().relative_to(ARCHIVE.resolve()).parts
        except (ValueError, OSError):
            parts = (p.name,)
        grp = "/".join(parts[:2])
        ent = blocked.setdefault(grp, [0, 0, msg])
        ent[0] += 1
        ent[1] += p.stat().st_size if p.is_file() else dir_size(p)
    if blocked:
        print(f"   ⛔ 结构性保护拒删 {sum(v[0] for v in blocked.values())} 条 / "
              f"{fmt(sum(v[1] for v in blocked.values()))}——guard() 摁住的 progress.json·runtime·"
              f"zcode-backup 这类，与引用保护是两道闸，**永远不会自动清**（逐条明细＝"
              f"`runtime\\python\\python.exe 工具脚本\\tidy_archive_overdue.py --days {days}`）")
        for grp, (n, _b, _s) in sorted(blocked.items(), key=lambda x: -x[1][0])[:5]:
            print(f"     {n} 条  {grp}")
        if len(blocked) > 5:
            print(f"     …另有 {len(blocked) - 5} 组（分组名＝`_archive/` 下前两级）")
    sz = 0
    if apply:
        for p in deletable:
            sz += rm(p, allow_archive_purge=True)
        prune_empty(ARCHIVE)
    else:
        sz = sum(p.stat().st_size for p in deletable if p.is_file())
    return len(deletable), sz, len(protected), sum(v[0] for v in blocked.values())


def temp_purge_candidates(days, blob=None, stats=None):
    """临时文件 深扫的候选收集（纯收集，不删；purge_temp_deep 与回归测试共用）。

    返回 (victims [(路径, 字节)], protected [路径])。
    `stats["examined"]`（可选出参）＝走到的**非脚本、非点文件、非 chrome profile 子树**的
    文件数，不计年龄、不计点名保护（F5 ③ 的输入：`keep_temp_dirs()` 或排除判据一旦写宽，
    表现同样只是「今晚 0 个」，与真的没有无法区分）。
    """
    if stats is not None:
        stats["examined"] = 0
    if blob is None:
        blob = rule_doc_blob()
    cutoff = time.time() - days * 86400
    prof_roots = [os.path.normcase(os.path.normpath(str(r))) for r in extra_profile_roots() if r.is_dir()]
    keep_names = documented_file_names()
    victims, protected = [], []
    seen = 0
    for root, dirs, files in os.walk(TMP, onerror=note_walk_error):
        dirs[:] = [d for d in dirs if d not in keep_temp_dirs()]
        # 1104：profile 根的识别原先只看 `临时文件/` 与仓根的**直接子目录**（`extra_profile_roots()`），
        # 于是测试副本树里嵌了四层的 profile 整个漏出排除面——实盘抓到
        # `临时文件\enterprise-ui-gv17DH\publish-pipeline\profiles\迁移验收B\shunqi\Default\
        # Extension Rules|Scripts|State/000003.log` 三个 .log 进了深扫候选（`test_tidy_guard.py`
        # 第 8 节当场判红）。改成**结构判定**：任意一层只要直接子目录里有 `Default`，这一层就是
        # chrome profile 根 ⇒ 它自己的文件与整棵子树都不进候选（登录态谁都不许按年龄动）。
        # ⚠ 方向＝**收紧**删除面（多保护一层），不是放宽；A 段要不要也按结构去清嵌套缓存是另一回事，
        #   那会**放宽**删除面，须用户点名。
        if "Default" in dirs:
            dirs[:] = []
            continue
        for f in files:
            p = Path(root) / f
            if p.name.startswith("."):
                continue
            if p.suffix.lower() in SCRIPT_EXTS:
                continue
            np_ = os.path.normcase(os.path.normpath(str(p)))
            if any(np_.startswith(pr + os.sep) for pr in prof_roots):
                continue
            seen += 1
            if f.lower() in keep_names or f in keep_names:
                protected.append(p)
                continue
            try:
                if p.stat().st_mtime >= cutoff:
                    continue
                victims.append((p, p.stat().st_size))
            except OSError:
                continue
    if stats is not None:
        stats["examined"] = seen
    return victims, protected


def purge_temp_deep(apply, days, stats=None):
    """`临时文件/` 里 ≥days 天未动的**非脚本**文件清除（0918 用户定；脚本走归档那条路）。

    排除（宁滥勿缺，见 temp_purge_candidates）：`_polish_hand`/`_backend_batch`（含 0922 起的
    **按企业分段**目录 `_backend_batch_<企业名>`，见 keep_temp_dirs()）账本与
    回填链路、点文件（运行台账）、脚本类（归档路径管：≥7 天且未被点名才**搬**，不是删）、
    chrome profile 子树（里面有登录态，缓存归 A 段管、**登录态谁都不许按年龄动**）、
    被规则文档/记忆点名的文件名（如 `wx_pub.json`）。
    返回 (清除个数, 释放字节, 引用保护个数)。
    `stats` 原样透传给 `temp_purge_candidates`（F5 ③ 的 `examined` 出参）。
    """
    if not TMP.is_dir() or days <= 0:
        if stats is not None:
            stats["examined"] = 0
        return 0, 0, 0
    victims, protected = temp_purge_candidates(days, stats=stats)
    if not victims and not protected:
        return 0, 0, 0
    sz = sum(s for _p, s in victims)
    if apply:
        for p, s in victims:
            got = rm(p)
            if got == 0:
                sz -= s
        prune_empty(TMP, keep=keep_temp_dirs())
    return len(victims), sz, len(protected)


# 0918 用户定：回收区也按 7 天保留清（`project-workspace-tidy-0905` 记忆已就地标注旧口径作废）。
# 引用保护会被历史日志里的路径提及挡住（「确认后可整体清空」那句），这里显式豁免。
# ⚠ 别往这里加没把握的东西——能进名单的前提是用户明确点过头。
ARCHIVE_PURGE_ALLOW = ("202609/trash",)
# 1014 用户定「引用保护尺度：超过 2 周就删」——引用保护从此有**过期日**：
#   归档条目除够龄（PURGE_DAYS）外，再老过 ARCHIVE_PROTECT_MAX_DAYS 就照清，即使仍被活文档字面点名。
#   为什么：这些字面引用多数是「当年挪去哪儿了」的历史说明，不是随时要按的回滚键；没有上限时实测
#   每晚 1991 个够龄候选、清除 0 个（脚本自己都告警「这一段实际不干活」）。
ARCHIVE_PROTECT_MAX_DAYS = 14
# 例外位：活文档点名、且**真的还打算拿来回滚**的目标——多老都留（1009 用户明确「要留」那两组）。
#   ⚠ 只许写两位路径（`<月目录>/<条目>`），并逐条写清理由；拿不准就别加，让它按上限清掉。
ARCHIVE_KEEP_REFERENCED = (
    ("202609/memory-backup-20260915", "记忆正本回滚位：AGENTS.md 经验沉淀节与记忆册都指向它"),
    ("202609/derived-style-book-retired-20260918", "写法派生册退役留底：规范/各平台写法规范.md 引用作取证"),
)
# 本轮「被引用但已过保护期、又不在例外位」的条目（报告用；purge_archive 每轮重置）
PROTECT_EXPIRED = []
# shell 重定向事故会落下的文件名（小写比对）。cmd 不认识 PowerShell 的 `$null`，
# 于是 `... > $null` 里的 `$null` 被当成目标文件名，被重定向的输出真的写进这个文件。
# 0917 实测：一个 `$null` 收了 1240 B 的 git stderr 警告 —— 旧判据要求「体积为 0」，
# 所以它既没被删掉、夜里也不会被清（这类名字在本工作空间不可能是正常文件）。
SHELL_JUNK_NAMES = {"$null", "$true", "$false", "$env", "$_", "$?", "$pwd", "$error",
                    "$profile", "$lastexitcode", "$psitem", "$host"}


def clean_root_junk(apply):
    """工作空间根的 shell 重定向残留（裸 `{`、`$null` 等）直接删。

    两条判据，命中任一即算残留：
      ① 名字不以字母/数字/汉字开头，**且体积为 0**（裸 `{`、`&` 这类）；
      ② 名字是 shell 自动变量（`$null` 这类）——**不看体积**，因为被重定向的
         输出会写进去（0917 的 1240 B `$null` 就是漏在两条之间的那个口子）。
    其它根目录文件（含空目录）一律只报告。
    """
    n = 0
    for p in sorted(ROOT.iterdir()):
        if not p.is_file() or not p.name[0:1]:
            continue
        named = p.name.lower() in SHELL_JUNK_NAMES
        if not named:
            if p.name[0].isalnum():
                continue
            if p.name[0] > "\x7f":  # 汉字等非 ASCII
                continue
            try:
                if p.stat().st_size != 0:
                    continue
            except OSError:
                continue
        n += 1
        print(f"   shell 残留 {p.name}" + ("" if named else "（0 字节）"))
        if apply:
            try:
                guard(p)
                p.unlink()
            except (OSError, RuntimeError) as e:
                print(f"   ⚠ 删除失败 {p}: {e}")
    return n


# ---------------------------------------------------------------- D 段 · 交付包留新清老（1013 接线）
#
# 规则正本＝`规范/发布打包与迁移.md`「U 盘交接位只留现行包，老包随手清（0929 用户定）」——
# 那一条 0929 是**人工**执行的，判据一直没接到每晚的瘦身里。1013 实测：`导出整体包/` 连三晚被本脚本
# 自己的「大头」行报成全仓 52%→57%（4.28 / 4.28 / 5.73 GB），而这两个包目录里的字节**没有任何一段管过**
# （`导出整体包` 只出现在 `REGEN_EXCLUDE_PARTS`——那是「别从别处扫进来」，不是「这儿归谁管」）。
# 本段补的就是这一格：交付包是「一次性的可再生产物」里最大的一块，却躺在所有段的扫描面之外。
#
# 三条判据**同时**成立才动（①族内不是最新号 ②账本证明有更新的一次全绿打包取代了它 ③够老）；
# 账本读不到 ⇒ 那一族整族不判。宁可一晚不清 4 GB，也不能把唯一一份交付物清掉。
# ⚠ 面按**文件名模式**认，绝不按「这两个目录里的所有 zip」认：0929 那条明确把
#   `示例企业D客户机内容包-*.zip`（它就躺在 `导出整体包/` 里）与 `D:/path/to/ops-share\deploy\` 排除在清理面外，
#   `FULL_PKG_RE`/`UPDATE_PKG_RE` 就是那次排除的机器实现——放宽成「按目录扫」＝下一次清掉客户的物料。
# ⚠ 动作＝**真删**（1014 用户定「U 盘交接位的老包可以自动删，工作空间的老包也可以删」，不再走回收站）：
#   工作空间内的路径走 `guard()`→`rm()`（全仓唯一删除闸）；交接位在库外，删之前必须先证明它确实落在
#   「`publishcenter.backupPath` 反推出的迁移根」之下、且名字匹配两族包名 RE，二者缺一就不碰。
#   没有回收站兜底 ⇒ 三条判据 ＋ 账本 fail-closed ＋ 交接位「新包先到位并复验」这道闸一道都不许放宽；
#   唯一的退路是重新打一次包（所以「族内最新号」永远保留）。
# 断言＝`test_tidy_guard.py` 第 15 节（含「摘掉账本闸就会多清 3 个」的变体证明，防这条闸是恒过）。

PACKAGE_DIRS = ("导出整体包", "发布更新包")     # 工作空间内的两个包目录（in_ws 那一半）
# 1016 用户定：回滚窗从 7 天收到 3 天（交付包一天可再打一发的成本远低于占盘的代价）。
# ⚠ 这是「够老」那一条的天数，四道闸本身一条没放宽；真删无回收站，退路＝重新打包。
PACKAGE_KEEP_DAYS = 3
HANDOFF_UPDATE_SUBDIR = PACKAGE_DIRS[1]        # 交接位上的更新包子目录（与库内同名，0929 那轮就这么放）
FULL_PKG_RE = re.compile(r"^(?:WorkbuddyWorkSpace|PublishCenter)-V(\d+)\.zip$")
# 1208：两代版本号都要能识别（旧包仍在盘上）。比较 key 用 _version_seq 的 5 元组。
VER_ANY_RE = re.compile(r"^((?:\d{4}\.\d{2}\.\d{2}-r\d+)|(?:\d{4}\.\d{2}\.\d{2}\.\d{4,}))$")
UPDATE_PKG_RE = re.compile(
    r"^PublishCenter-update-((?:\d{4}\.\d{2}\.\d{2}-r\d+)|(?:\d{4}\.\d{2}\.\d{2}\.\d{4,}))\.zip$")
LEDGER_VERSION_RE = VER_ANY_RE


def _version_seq(v):
    """版本串 → 可比 5 元组（现行 `(1,0,0,0,N)` > 旧 `(0,Y,M,D,N)`）；解析不了 None。"""
    s = str(v or "").strip()
    m = re.match(r"^(\d{4})\.(\d{2})\.(\d{2})\.(\d{4,})$", s)
    if m:
        return (1, 0, 0, 0, int(m.group(4)))
    m = re.match(r"^(\d{4})\.(\d{2})\.(\d{2})-r(\d+)$", s)
    if m:
        return (0, int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4)))
    return None


def handoff_subdir(root=None):
    """交付物根的子目录名，唯一实现＝config.json 的 usbBackup.workspaceSubdir（读不到返回 None，
    调用方按「交接位那一半不跑」处理——宁可一晚不清包，也不猜一个目录名去删库外文件）。"""
    base = Path(root) if root else ROOT
    try:
        cfg = json.loads((base / "publish-pipeline" / "config.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    sub = ((cfg.get("usbBackup") or {}).get("workspaceSubdir") or "").strip()
    return sub or None


def handoff_root(root=None, key="publishcenter.backupPath", legacy="backup"):
    """交接位（U 盘／1013 起的 D 盘暂存位）的**迁移根**，落点随本地备份路径反推。

    路径来源（2026-11-02 起）＝repo-local git config `publishcenter.backupPath`；旧机的
    legacy `backup` remote 仍作回退。改成配置键是因为 OpenChamber 的 source-control 绑定
    拒绝本地路径 remote。

    规则与 `mirror_assets_to_usb.ps1` 同一条（正本＝`publish-pipeline/config.json` 的 `usbBackup`）：
    1016 起路径指向 `<介质根>/git/PublishCenter.git` ⇒ 往上两级＝**介质根**，
    交付物根再往里一层＝`<介质根>/<usbBackup.workspaceSubdir>`（现值 workspace）。
    ⚠ **这里不写盘符**：换介质只改配置一处、本段跟着走；写死会让副本机静默去删别人的盘
      （与「任何代码不得写死旧根名」同一条规矩）。
    读不到路径／目录不存在／反推结果落在工作空间**之内** ⇒ None＝交接位那一半不跑（不猜路径）。
    """
    base = Path(root) if root else ROOT
    url = None
    try:
        p = subprocess.run(["git", "-C", str(base), "config", "--get", key],
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        url = (p.stdout or "").strip() or None
    except OSError:
        url = None
    if not url:                                  # legacy fallback: [remote "backup"] in .git/config
        try:
            lines = (base / ".git" / "config").read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            return None
        in_blk = False
        for ln in lines:
            s = ln.strip()
            if s.startswith("["):
                in_blk = s == '[remote "%s"]' % legacy
                continue
            if in_blk and s.startswith("url"):
                url = s.split("=", 1)[1].strip() if "=" in s else None
                break
    if not url:
        return None
    url = re.sub(r"^file://", "", url).replace("\\", "/").rstrip("/")
    if not (re.match(r"^[A-Za-z]:/", url) or url.startswith("/")):
        # 相对 URL（`nowhere/x.git` 这种）反推出来是「当前目录往上两级」——那不是交接位，是**这台机的
        # 工作目录**，扫它等于把真工作空间的包混进假 root 的候选里（1014 写回归时就是这么撞上的）。
        return None
    media = Path(os.path.normpath(str(Path(url).parent.parent)))   # 1016 布局：裸仓＝<介质根>\git\X.git
    if not media.is_dir():
        return None
    sub = handoff_subdir(base)
    if not sub:
        return None                                               # 配置读不到 ⇒ 不猜目录名
    mig = media / sub                                             # 交付物根＝<介质根>\workspace
    if not mig.is_dir():
        return None                                               # 还没迁到新布局 ⇒ 这一半不跑
    try:                       # 迁移根在库内＝备份路径指回了工作空间，不许按库外那套删法处理
        mig.resolve().relative_to(Path(base).resolve())
        return None
    except (ValueError, OSError):
        return mig


def usb_media_root(root=None):
    """交接介质（U 盘）那侧的交付物根＝`publishcenter.usbPath` 上两级再加 `workspaceSubdir`。

    只给**介质面报黄**用，不参与删除面（`package_scan_roots` 不列它）。1013 口径没被推翻：
    盘是活目标（便携机也在写），自动删它上面的东西需要单独点头；而「盘上攒老包」这件事
    在 1106 换盘当天被实测出来——旧盘比暂存位多攒了 22 个更新包，而 D 段一个都没报过，
    因为扫描面只覆盖 backupPath 那一侧。⇒ 现在每天报一行，删除仍等人。
    """
    return handoff_root(root=root, key="publishcenter.usbPath", legacy="usb")


def report_media_packages(root=None, ledgers=None, min_days=0):
    """介质面：盘上两族包各有多少、其中「老于现行号且 ≥min_days 天没动」的有几个、占多少字节。

    返回统计，**绝不删**。年龄闸与 D 段主面同口径（`--package-days`）：不加它的话，今晚刚推上盘的
    包当晚就被报成老包，第二天还在报——那是噪音，噪音会把真攒下来的 22 个盖住（1106 实测形状）。
    `min_days<=0`＝体检时想看全量，一个都不过滤。
    """
    out = {"present": False, "full": 0, "update": 0, "old": 0, "bytes": 0, "old_bytes": 0}
    mig = usb_media_root(root=root)
    if mig is None:
        print("  介质面：读不到 `publishcenter.usbPath`／介质不在位 ⇒ 本轮不报"
              "（这不等于「盘上没有老包」）")
        return out
    out["present"] = True
    led = ledgers if ledgers is not None else package_ledgers(root=root)
    rows = []
    for sub, fam_hint in ((None, "full"), (HANDOFF_UPDATE_SUBDIR, "update")):
        d = mig if sub is None else mig / sub
        if not d.is_dir():
            continue
        for f in sorted(d.iterdir()):
            if not f.is_file():
                continue
            sq = package_seq(f.name)
            if not sq:
                continue
            try:
                size = f.stat().st_size
                age = (time.time() - f.stat().st_mtime) / 86400.0
            except OSError:
                continue
            rows.append({"family": sq[0], "seq": sq[1], "name": f.name, "size": size,
                         "age": age, "path": str(f)})
    out["full"] = len([r for r in rows if r["family"] == "full"])
    out["update"] = len([r for r in rows if r["family"] == "update"])
    out["bytes"] = sum(r["size"] for r in rows)
    print(f"  介质面（只报不删）在 {mig}：整体包 {out['full']} 个、更新包 {out['update']} 个，"
          f"合计 {fmt(out['bytes'])}")
    for fam, lab in (("full", "整体包"), ("update", "更新包")):
        in_fam = [r for r in rows if r["family"] == fam]
        if not in_fam:
            continue
        cur = led.get(fam)          # 账本形态：full＝int，update＝(年,月,日,r) 元组；读不到＝None
        if cur is None:
            print(f"     {lab}：账本读不到 ⇒ 这一族只报个数、不判老不老（fail-closed，别猜现行号）")
            continue
        olds = [r for r in in_fam if r["seq"] < cur and r["age"] >= min_days]
        out["old"] += len(olds)
        out["old_bytes"] += sum(r["size"] for r in olds)
        print(f"     {lab}：账本现行 {pkg_seq_text(cur)} ／ 盘上 {len(in_fam)} 个，"
              f"老于现行且 ≥{min_days} 天没动的 {len(olds)} 个 / {fmt(sum(r['size'] for r in olds))}")
        for r in sorted(olds, key=lambda x: str(x["seq"]))[:12]:
            print(f"        {r['name']}（{fmt(r['size'])}，{r['age']:.0f} 天没动）")
        if len(olds) > 12:
            print(f"        …… 另有 {len(olds) - 12} 个同类")
    if out["old"]:
        print("     ⚠ 处置需要人点头：介质是活目标（便携机也在写），D 段对盘上一个字节都不删；"
              "拉回暂存位还是就地清，由人判（同「盘上更新件的归属」那条）。")
    else:
        print("     盘上没有老于现行号的包（或这一族根本没攒下东西）。")
    return out


def package_scan_roots(root=None):
    """清理面＝四个扫描根：工作空间两个目录 ＋ 交接位迁移根 ＋ 交接位的 `发布更新包/`。

    每条带 `in_ws`（决定走 `guard()` 还是走「必须在迁移根之下」那道闸）与 `label`（＝位置，
    交接位那道「同位置要有更新的包」的闸按位置算、不按全仓算——0929 的原话是「新包先复验、再删老包」，
    复验的对象是**交接位上那份新包**，库里有没有都不算）。
    """
    base = Path(root) if root else ROOT
    out = [{"label": d, "path": base / d, "in_ws": True} for d in PACKAGE_DIRS]
    mig = handoff_root(root=root)
    if mig is not None:
        out.append({"label": "交接位·迁移根", "path": mig, "in_ws": False})
        out.append({"label": "交接位·发布更新包", "path": mig / HANDOFF_UPDATE_SUBDIR, "in_ws": False})
    return out


def pkg_seq_text(seq):
    """号的可读写法：int→`V26`；现行 5 元组→`#0007`；旧 5 元组→`2026.10.13-r25`。"""
    if isinstance(seq, int):
        return "V%d" % seq
    if isinstance(seq, tuple) and len(seq) == 5:
        if seq[0] == 1:
            return "#%04d" % seq[4]
        return "%04d.%02d.%02d-r%d" % (seq[1], seq[2], seq[3], seq[4])
    return str(seq)


def package_seq(name):
    """包名 → (族, 号)；名字不匹配两族任何一条 RE ⇒ None（客户侧物料与非包文件都从这儿被排除）。

    ⚠ 更新包的 r 号必须按**数**比：`-r8` 与 `-r25` 走字典序会把 r25 判成比 r8 旧。
      号用 5 元组（代, 年, 月, 日, 序号）比，新旧两代混排也正确。
    """
    m = FULL_PKG_RE.match(name)
    if m:
        return "full", int(m.group(1))
    m = UPDATE_PKG_RE.match(name)
    if m:
        return "update", _version_seq(m.group(1))
    return None


def package_ledgers(root=None):
    """两族各自的「现行号」账本，读不到即 None（该族整族不判）。

    · 整体包＝`publish-pipeline/full-package-versions.json` 的 `last_issued`——
      `make_full_package.py` 只在**打包校验全绿之后**才写它，所以「包号 < last_issued」
      ＝确有更新的一次已复验打包存在，这正是 0929 那条「新包先复验、再删老包」的证据形式。
    · 更新包＝`publish-pipeline/VERSION.json` 的 `version`（1013 起由 `gen_release.py` 从 git 派生，
      `make_update_package.py` 出包时就按它命名 ⇒ 包号只会 ≤ 账本号，账本反而更旧就说明包是手工出的）。
    """
    base = Path(root) if root else ROOT
    out = {"full": None, "update": None}
    try:
        v = json.loads((base / "publish-pipeline" / "full-package-versions.json")
                       .read_text(encoding="utf-8")).get("last_issued")
        if isinstance(v, int):
            out["full"] = v
    except (OSError, ValueError):
        pass
    try:
        raw = str(json.loads(
            (base / "publish-pipeline" / "VERSION.json")
            .read_text(encoding="utf-8")).get("version") or "")
        seq = _version_seq(raw)
        if seq:
            out["update"] = seq
    except (OSError, ValueError):
        pass
    return out


def package_candidates(root=None):
    """扫四个扫描根里名字匹配两族 RE 的 zip（纯收集：不判年龄、不动盘；只进一层，不递归）。

    返回 (rows, foreign)。rows 每条 {path,name,rel,family,seq,size,mtime,age_days,loc,in_ws}；
    foreign＝这些目录里**名字不匹配**的 .zip（客户侧物料、或包名格式又变了）——只报告、永不进判据，
    但必须在日志里点名：「目录里有 zip 而本段一个都没认出来」就是本段的静默失效形态。
    """
    rows, foreign = [], []
    for sr in package_scan_roots(root=root):
        p = sr["path"]
        if not p.is_dir():
            continue
        try:
            entries = sorted(p.iterdir())
        except OSError:
            note_walk_error(OSError("读不到 %s" % sr["label"]))
            continue
        for f in entries:
            if not f.is_file():
                continue
            seq = package_seq(f.name)
            if seq is None:
                if f.suffix.lower() == ".zip":
                    foreign.append(f)
                continue
            try:
                st = f.stat()
            except OSError:
                continue
            rows.append({"path": f, "name": f.name, "rel": "%s/%s" % (sr["label"], f.name),
                         "family": seq[0], "seq": seq[1], "size": st.st_size,
                         "mtime": st.st_mtime, "loc": sr["label"], "in_ws": sr["in_ws"],
                         "age_days": int((time.time() - st.st_mtime) // 86400)})
    return rows, foreign


def stale_package_verdicts(rows, ledgers, days, now=None, handoff_ok=None):
    """纯判据（不碰盘，便于逐条断言）→ [(row, verdict, 原因)]。

      `keep-current` 族内最新号＝本机手上那份现行交付物，永远留；
      `keep-young`   mtime 未过 `days` 天（当日/次日的回滚窗还在）——这条**不算候选**，只算扫描面；
      `keep-ledger`  该族账本读不到，或账本现行号并不比这个包新（没有「更晚一次全绿打包」取代它）；
      `keep-handoff` 交接位（库外）那份：同一交接位里没有更新的包在等取走，或那份新包**没复验过**；
      `stale`        上面四条都不成立 ⇒ 才进清理名单。
    `days<=0`＝本段关掉（main 记 `ran=False`，不参与连续性回放，免得每次关闸都攒出假告警）。
    ⚠ `handoff_ok(loc, newest_row)`＝调用方给的「交接位新包已到位并复验」判定（md5 那种重活留给调用方
      惰性做）。**没接线（None）⇒ 交接位一个都不判**：宁可库外那半晚点清，也不拿没验证的包当依据去删老的。
    """
    out = []
    top, top_loc, newest_loc = {}, {}, {}
    for r in rows:
        cur = top.get(r["family"])
        if cur is None or r["seq"] > cur:
            top[r["family"]] = r["seq"]
        key = (r["family"], r["loc"])
        if key not in top_loc or r["seq"] > top_loc[key]:
            top_loc[key] = r["seq"]
            newest_loc[key] = r
    cutoff = (now if now is not None else time.time()) - days * 86400
    for r in rows:
        fam, seq = r["family"], r["seq"]
        if days <= 0:
            out.append((r, "keep-young", "本段未启用（--package-days 0）"))
            continue
        if seq == top.get(fam):
            out.append((r, "keep-current", "族内最新号，现行交付物"))
            continue
        if r["mtime"] >= cutoff:
            out.append((r, "keep-young", "%d 天前还在动，回滚窗未过" % r["age_days"]))
            continue
        led = (ledgers or {}).get(fam)
        if led is None:
            out.append((r, "keep-ledger", "该族账本读不到 ⇒ 整族不判（fail-closed）"))
            continue
        if not (seq < led):
            out.append((r, "keep-ledger",
                        "账本现行号 %s 没覆盖它（本机这份是账本之后手工出的）" % pkg_seq_text(led)))
            continue
        if not r.get("in_ws", True):        # 库外（交接位）：0929 的原话是「新包先复验，再删老包」
            key = (fam, r["loc"])
            if seq >= top_loc.get(key, seq):
                out.append((r, "keep-handoff", "这个交接位上它已是最新号——对方还没别的可取，先不删"))
                continue
            if handoff_ok is None:
                out.append((r, "keep-handoff", "调用方没接「交接位新包已复验」的判定 ⇒ 库外这一半不判"))
                continue
            if not handoff_ok(r["loc"], newest_loc.get(key)):
                out.append((r, "keep-handoff",
                            "交接位那份新包（%s）没复验过 ⇒ 按 0929 的顺序不删老包"
                            % pkg_seq_text(top_loc.get(key))))
                continue
            out.append((r, "stale", "库外交接位：族内非最新 ＋ 账本已覆盖（%s） ＋ %d 天没动 ＋ "
                        "同位新包已到位并复验" % (pkg_seq_text(led), r["age_days"])))
            continue
        out.append((r, "stale", "族内非最新 ＋ 账本已出更近的包（%s） ＋ %d 天没动"
                    % (pkg_seq_text(led), r["age_days"])))
    return out


def file_md5(p, chunk_bytes=8 * 1024 * 1024):
    """整文件 md5（流式读，别 `read()`——交付包是 GB 级的）。读不到返回 None（调用方按「没复验过」算）。"""
    h = hashlib.md5()
    try:
        with open(p, "rb") as f:
            for blk in iter(lambda: f.read(chunk_bytes), b""):
                h.update(blk)
    except OSError:
        return None
    return h.hexdigest()


def zip_structurally_ok(p):
    """zip 结构自检：只读中央目录、**不解压**，半截/坏副本在这里会露出来。

    用在「库里已经没有同名原件可比」那一支——0929 的复验是两侧对 md5，本机那份被清掉后无从对照，
    退一步至少证明交接位上这份新包不是半截文件：比「什么都不比」强，比「全量 md5」便宜得多。
    """
    try:
        with zipfile.ZipFile(p) as z:
            return bool(z.namelist())
    except (OSError, zipfile.BadZipFile):
        return False


def handoff_newpkg_ok(rows, newest, md5=None):
    """0929「新包先逐件 md5 复验 SAME，再删老包」的机器形式——只对交接位那份**新包**下判定。

    · 交接位没有新包（newest 为 None）⇒ False；
    · 库内有同名件 ⇒ 尺寸相同**且** md5 相同才算过；
    · 库内没有同名件（包发出去后本机已清）⇒ 没有可比的一侧，改走 zip 结构自检，过了才放行。
    `md5` 只为回归测试注入假摘要（别在测试里真算 GB 级文件）；缺省＝`file_md5`。
    """
    if newest is None:
        return False
    md5 = md5 or file_md5
    twin = [r for r in rows if r.get("in_ws") and r["name"] == newest["name"]]
    if not twin:
        return zip_structurally_ok(newest["path"])
    src = twin[0]
    if src["size"] != newest["size"]:
        return False
    a, b = md5(src["path"]), md5(newest["path"])
    return bool(a) and a == b


def delete_package_paths(paths, root=None):
    """真删老交付包（1014 用户定「两边都真删，不再走回收站」）→ (删除个数, 释放字节, 说明)。

    · 库内路径交给 `rm()`——它内部过 `guard()`（越界与受保护面照旧拒、失败打 ⚠ 不抛）；
    · 库外（交接位）路径先证两件事才动手：**名字匹配两族包名 RE** ＋ **解析后确实在 `handoff_root()`
      反推出的迁移根之下**。任一不成立 ⇒ 原样留着、写进说明，不猜路径也不放宽判据。
    ⚠ 回收站兜底按用户指示取消了：误删的退路＝重新打一次包。所以「族内最新号保留」「账本覆盖」
      「够老」「交接位新包先到位并复验」这四道闸与这里的两道路径校验，都不许再松。
    """
    base = (Path(root) if root else ROOT).resolve()
    mig = handoff_root(root=root)
    n = sz = 0
    notes = []
    for p in paths:
        q = Path(p)
        try:
            rq = q.resolve()
        except OSError:
            notes.append("解析不了路径：%s" % q)
            continue
        if package_seq(q.name) is None:
            notes.append("名字不匹配两族包名，拒删：%s" % q)
            continue
        if base in rq.parents:
            got = rm(q)
            if got:
                n += 1
                sz += got
            continue
        if mig is None:
            notes.append("交接位反推不到（publishcenter.backupPath 读不到或目录不在）⇒ 库外这份不删：%s" % q)
            continue
        try:
            rq.relative_to(mig.resolve())
        except (ValueError, OSError):
            notes.append("不在交接位迁移根之下，拒删：%s" % q)
            continue
        try:
            size = rq.stat().st_size
            rq.unlink()
            n += 1
            sz += size
        except OSError as e:
            notes.append("删除失败（占用？）：%s — %s" % (q.name, e))
    return n, sz, "；".join(notes)


def clean_stale_packages(apply, days, stats=None, root=None, deleter=None, md5=None):
    """D 段主流程 → (动了几个, 释放字节, 被留下的判定条数)。

    体检只算不碰盘（第 1 个数＝判成该清的个数，与 B/C 段的口径一致）；apply 才把 `stale` 交给
    `deleter`（缺省＝`delete_package_paths`，**真删**）。`deleter`/`md5` 两个注入点只为回归测试
    造假动作与假摘要——真跑一律走真删与真摘要。
    `stats`（可选出参）＝{"examined": 面内匹配包名的文件数, "verdicts": {verdict: 个数},
    "foreign": [面外 zip 名]}。⚠ `examined` 在**任何判定与删除之前**计数（F5 ③ 扫描面的输入：
    包名格式一改、目录一挪，表现都只是「今晚 0 个」，与真的没有长一样）。
    `days<=0`＝本段没启用 ⇒ 一个都不判、直接返回 (0,0,0)，main 记 `ran=False`
    （「没启用」与「跑了但没候选」必须分开，否则每次关闸都攒出假告警）。
    """
    if stats is None:
        stats = {}
    stats["examined"] = 0
    stats["verdicts"] = {}
    stats["foreign"] = []
    if days <= 0:
        return 0, 0, 0
    rows, foreign = package_candidates(root=root)
    stats["examined"] = len(rows)
    stats["foreign"] = [f.name for f in foreign]
    ledgers = package_ledgers(root=root)
    # 交接位那道「新包先到位并复验」的闸：惰性算（md5 是 GB 级的活，别每晚都为它跑一遍），
    # 同一份新包一晚只算一次，且把「怎么复验的」记下来——报告里不许含糊。
    checked = {}

    def _handoff_ok(loc, newest):
        if newest is None:
            return False
        key = (loc, newest["family"], newest["name"])
        if key not in checked:
            twin = [r for r in rows if r.get("in_ws") and r["name"] == newest["name"]]
            checked[key] = (handoff_newpkg_ok(rows, newest, md5=md5),
                            "与库内同名件比尺寸＋md5" if twin else "库内已无同名件 ⇒ 只做 zip 结构自检")
        return checked[key][0]

    verdicts = stale_package_verdicts(rows, ledgers, days, handoff_ok=_handoff_ok)
    stale = [(r, why) for r, v, why in verdicts if v == "stale"]
    for _r, v, _w in verdicts:
        stats["verdicts"][v] = stats["verdicts"].get(v, 0) + 1
    kept_n = len(verdicts) - len(stale)
    stale_paths = {r["path"] for r, _w in stale}
    ws_stale = [x for x in stale if x[0].get("in_ws", True)]
    hf_stale = [x for x in stale if not x[0].get("in_ws", True)]
    mig = handoff_root(root=root)
    for fam, lab in (("full", "整体包"), ("update", "更新包")):
        in_fam = [r for r in rows if r["family"] == fam]
        led = ledgers.get(fam)
        if not in_fam:
            print(f"  {lab}：面内没有（目录不存在，或包名不匹配两族 RE）")
            continue
        print(f"  {lab}：账本现行 {pkg_seq_text(led) if led else '读不到（该族不判）'}"
              f" ／ 面内 {len(in_fam)} 个（库内 {len([r for r in in_fam if r.get('in_ws')])}、"
              f"交接位 {len([r for r in in_fam if not r.get('in_ws')])}），"
              f"待留 {len(in_fam) - len([r for r in in_fam if r['path'] in stale_paths])} 个")
    if stale:
        print(f"  {'待真删' if not apply else '真删'} {len(stale)} 个 / "
              f"{fmt(sum(r['size'] for r, _w in stale))}"
              f"（库内 {len(ws_stale)} 个 / {fmt(sum(r['size'] for r, _w in ws_stale))}，"
              f"交接位 {len(hf_stale)} 个 / {fmt(sum(r['size'] for r, _w in hf_stale))}）")
        for r, why in sorted(stale, key=lambda x: x[0]["rel"]):
            print(f"     {r['rel']}（{fmt(r['size'])}，{r['age_days']} 天没动）— {why}")
    else:
        print("  无「族内非最新＋账本已被更近的包取代＋够老（交接位还要新包先到位并复验）」成立的包")
    for (loc, _fam, name), (ok, how) in sorted(checked.items()):
        print(f"   交接位复验：{loc} 的 {pkg_seq_text(package_seq(name)[1])} — {how} → "
              f"{'过' if ok else '不过（这一位上的老包本轮不删）'}")
    if hf_stale and not apply:
        print(f"   ⚠ 交接位在 {mig}（随 `publishcenter.backupPath` 反推）——真删后**没有回收站可取回**")
    if foreign:
        print(f"   ℹ 面外 zip {len(foreign)} 个（名字不匹配两族包名 ⇒ 本段永不碰，客户侧物料与认不出的包"
              f"都在这儿）：{', '.join(f.name for f in foreign[:5])}" + ("…" if len(foreign) > 5 else ""))
    if not apply:
        return len(stale), sum(r["size"] for r, _w in stale), kept_n
    if not stale:
        return 0, 0, kept_n
    res = (deleter or delete_package_paths)([r["path"] for r, _w in stale], root=root)
    moved, sz, note = res if isinstance(res, tuple) and len(res) == 3 else (res, 0, "")
    moved = int(moved or 0)
    if moved <= 0:
        print(f"   ⚠ 这一步一个都没删成：{note or '删除器返回 0'}（本段不重试别的删法，交人工看）")
        return 0, 0, kept_n
    print(f"   已真删 {moved} 个 / {fmt(sz)}（不可按名取回，退路＝重新打一次包）"
          + (f" — {note}" if note else ""))
    return moved, sz, kept_n


# ---------------------------------------------------------------- 报告项

def source_doc_leaks(root=None, min_bytes=None):
    """`临时文件/` 里属「源资料格式」的文件（**只报告，本脚本永不删**）。

    返回 `(warn, info)`，两项都是 `[(Path, size), ...]` 按体积降序：
      warn = ≥min_bytes 的 ⇒ 报告里逐条点名（大体积客户原件放在可丢弃区＝真隐患）
      info = 其余          ⇒ 报告里只出一行汇总（小体积验证残留，逐条报会变告警洪水）

    `root` 可传合成目录供回归测试用（默认 `None` ⇒ 扫真的 `临时文件/`，
    与 `archive_script_candidates(root=...)` 同一套约定）。
    不排除 `TEMP_KEEP_DIRS`：那两处排除是为「删」服务的，本函数只读不删，
    漏看一处就等于放过一处外泄。
    """
    if min_bytes is None:
        min_bytes = SOURCE_DOC_WARN_BYTES
    scan_root = TMP if root is None else Path(root)
    warn, info = [], []
    if not scan_root.is_dir():
        return warn, info
    for dirpath, _dirnames, files in os.walk(scan_root):
        for f in files:
            p = Path(dirpath) / f
            if p.suffix.lower() not in SOURCE_DOC_EXTS:
                continue
            try:
                s = p.stat().st_size
            except OSError:
                continue
            (warn if s >= min_bytes else info).append((p, s))
    warn.sort(key=lambda x: -x[1])
    info.sort(key=lambda x: -x[1])
    return warn, info


def report_only(archived_n=0, script_days=0, total=0, sizes=(), kept_by_docs=0):
    print("\n【只报告 · 需人工决定】")

    big = []
    if TMP.is_dir():
        for root, _d, files in os.walk(TMP):
            for f in files:
                p = Path(root) / f
                try:
                    s = p.stat().st_size
                except OSError:
                    continue
                if s >= BIG_FILE_MB * 1024 * 1024 and (
                        p.suffix.lower() in {".msi", ".zip", ".exe", ".7z", ".rar", ".iso", ".sqlite"}
                        # 1104：两份 Qoder 库快照实测 814 MB 躺在这儿，旧扩展名名单不含 .sqlite ⇒ 报告只写
                        # 「无 ≥100MB 的安装包/压缩包」，最大的那块反而看不见。只加进**只报告**面，
                        # 不进任何删除名单（TRASH_EXTS 那条断言照旧钉着）。
                        or ".bak-" in p.name.lower()):
                    big.append((p, s))
    if big:
        print(" 大体积安装包/压缩包/库快照（可再生则删，否则留）：")
        for p, s in sorted(big, key=lambda x: -x[1]):
            print(f"   {fmt(s):>10}  {p.relative_to(ROOT)}")
    else:
        print(" 无 ≥100MB 的安装包/压缩包/库快照。")

    # 0922 新增（P7）：客户原件类「源资料格式」文件躺在可丢弃区的探测。
    leak_warn, leak_info = source_doc_leaks()
    if leak_warn:
        print(f" ⚠ 临时文件/ 里有 ≥{SOURCE_DOC_WARN_BYTES // 1048576} MB 的「源资料格式」文件"
              f"（客户原件类，不可再生）：")
        for p, s in leak_warn:
            try:
                rel = p.relative_to(ROOT)
            except ValueError:
                rel = p
            print(f"   {fmt(s):>10}  {rel}")
        print("   → 临时文件/ **不随整体包分发**（make_full_package.py 排除它），且 C 段只按 TRASH_EXTS 清理")
        print("     ⇒ 放这里等于「没有备份 + 只靠扩展名侥幸不被自动删」。请搬到资产区：")
        print("       客户配图/介绍源资料 → 企业配图/<企业>/_原件/（在 TOP_DIRS 随包、在 PROTECTED_PARTS 永不被清、")
        print("                                            listImages() 非递归+图片白名单 ⇒ 不会被当成配图抓走）")
        print("       企业文档             → 知识库/<企业>知识库/raw/")
    elif leak_info:
        tot = sum(s for _p, s in leak_info)
        print(f" 临时文件/ 源资料格式文件：⚠ 档 0 个；小体积 {len(leak_info)} 个 / {fmt(tot)}"
              f"（<{SOURCE_DOC_WARN_BYTES // 1048576} MB，多为验证残留，不逐条点名"
              f"——探测器价值在变化不在每晚复读）。")
    else:
        print(" 临时文件/ 源资料格式文件：无。")

    scripts = []
    if TMP.is_dir():
        for root, dirs, files in os.walk(TMP):
            dirs[:] = [d for d in dirs if d != "_polish_hand"]
            for f in files:
                if Path(f).suffix.lower() in SCRIPT_EXTS:
                    scripts.append(Path(root) / f)
    if archived_n:
        tail = f"（本次已归档 {archived_n} 个）"
    elif script_days:
        tail = f"（已启用 ≥{script_days} 天自动归档，本轮没有够龄的）"
    else:
        tail = "；加 --archive-scripts-days N 可把「N 天未动且未被规则文档/skill 点名」的归档到 _archive/（搬不是删）"
    doc_tail = f"；其中 {kept_by_docs} 个够龄但因被规则文档/skill 点名而保留" if kept_by_docs else ""
    print(f" 临时文件/ 下脚本类文件 {len(scripts)} 个{tail}{doc_tail}——AGENTS.md 里多处当可复用生成器，"
          f"一律不按年龄删，归档也只是搬去 _archive/ 可搬回。")

    # 0918 新增：人工补发的「一次性配图」——它在 企业配图/ 下（PROTECTED_PARTS，本脚本永不碰），
    # 但会随上传慢慢攒体积，故**只报告**：几家企业各攒了多少、最老那张多久了，交人工决定删不删。
    once_root = ROOT / "企业配图"
    if once_root.is_dir():
        rows = []
        for ent in sorted([p for p in once_root.iterdir() if p.is_dir()]):
            d = ent / "_一次性"
            if not d.is_dir():
                continue
            n = 0
            tot = 0
            oldest = None
            for root, _dirs, files in os.walk(d):
                for f in files:
                    p = Path(root) / f
                    try:
                        st = p.stat()
                    except OSError:
                        continue
                    n += 1
                    tot += st.st_size
                    oldest = st.st_mtime if oldest is None else min(oldest, st.st_mtime)
            if n:
                age = int((time.time() - oldest) / 86400) if oldest else 0
                rows.append((ent.name, n, tot, age))
        if rows:
            print(" 企业配图/<企业>/_一次性/（人工补发的「仅本次使用」图，不进随机池）：")
            for name, n, tot, age in rows:
                print(f"   {name}: {n} 个 / {fmt(tot)}，最老的 {age} 天前")
            print("   → 该目录整个受保护（本脚本永不删）；确认那些稿子发完不再需要，手动清即可。")
        else:
            print(" 企业配图/_一次性/：无（没有「仅本次使用」的上传图）。")

    if ARCHIVE.is_dir():
        oldest = None
        try:
            for p in ARCHIVE.iterdir():
                try:
                    m = p.stat().st_mtime
                except OSError:
                    continue
                if oldest is None or m < oldest:
                    oldest = m
        except OSError:
            oldest = None
        age_tail = ""
        if oldest:
            age_tail = f"，最老条目 {(time.time() - oldest) / 86400:.0f} 天前"
        print(f" _archive/ 归档区 {fmt(dir_size(ARCHIVE))}{age_tail} —— ≥{PURGE_DAYS} 天的条目已按保留期自动清"
              f"（被规则文档/记忆点名的回滚路径除外）；7 天内的条目与整区清空仍须用户确认。")
        if PROTECT_EXPIRED:
            _ex = len(set(PROTECT_EXPIRED))
            print(f"      {ARCHIVE_PROTECT_MAX_DAYS} 天保护期本轮解除 {_ex} 个文件的引用保护（已计入清除）；"
                  "例外位保留：" + "、".join(k for k, _w in ARCHIVE_KEEP_REFERENCED) + "；"
                  "要永久保留某条就往 ARCHIVE_KEEP_REFERENCED 加一行并写理由。")
        print('      ⚠ 顺序教训（1014 实踩）：解除引用保护前**先改活文档里的引用**再清——本轮先清后改，'
              '让 8 处「见 _archive/… 脚本」的文档引用当场悬空（`_archive/` 不入 git、不随整体包，删了不可回滚）。'
              '清完必跑 `runtime/node/node.exe publish-pipeline/scripts/check_doc_refs.js`：悬空非 0 就是这行欠的债。')

    extra_json = [p.name for p in ROOT.glob("*.json") if p.name not in ROOT_JSON_WHITELIST]
    print(f" 根目录白名单外 JSON：{('、'.join(extra_json)) if extra_json else '无'}")

    empty_dirs = [p.name for p in ROOT.iterdir()
                  if p.is_dir() and not any(p.iterdir())]
    print(f" 根目录空目录：{('、'.join(empty_dirs)) if empty_dirs else '无'}")

    # 「剩余空间在哪」（0917 补）：总量里大头是固定资产，不列出来容易以为「还有得瘦」。
    # 复用本轮已经算过的顶层体积（root_child_sizes 走一遍全盘就够，别再来一遍）。
    if sizes:
        top = sorted(sizes, key=lambda x: -x[1])[:6]
        print(f" 工作空间 {fmt(total)} 的大头（根目录顶层前 6，降序）：")
        for name, s in top:
            pct = f"  （{s / total * 100:.0f}%）" if total else ""
            print(f"   {fmt(s):>10}  {name}{pct}")



# ---------------------------------------------------------------- 主流程

def load_state():
    try:
        return json.loads(STATE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_state(state):
    try:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError as e:
        print(f" ⚠ 状态写入失败: {e}")


def main():
    ap = argparse.ArgumentParser(description="工作空间每日瘦身整理")
    ap.add_argument("--apply", action="store_true", help="真正执行清理（缺省只体检）")
    ap.add_argument("--keep-days", type=int, default=3, help="截图/日志（C 段）保留天数，默认 3")
    ap.add_argument("--preview-days", type=int, default=2,
                    help="渲染中间物与预览页图（B 段）保留天数，默认 2 —— 它们全程可再生，比 C 段可以更短")
    ap.add_argument("--archive-scripts-days", type=int, default=0,
                    help="把 临时文件/ 下 ≥N 天未动、且未被规则文档/skill 点名的脚本「归档」到 "
                         "_archive/（0=只统计不搬，缺省 0）")
    ap.add_argument("--purge-days", type=int, default=PURGE_DAYS,
                    help="7 天保留（0918 用户定）：_archive/ 与 临时文件/ 里 ≥N 天未动的条目清除"
                         "（被规则文档/记忆点名的回滚路径与文件除外），默认 7、0=关闭")
    ap.add_argument("--sw-days", type=int, default=3,
                    help="Service Worker/CacheStorage 内容（A2 段）保留天数，默认 3")
    ap.add_argument("--package-days", type=int, default=PACKAGE_KEEP_DAYS,
                    help="D 段（1013 接线 0929，1014 扩到交接位＋改真删）：面＝工作空间 导出整体包/ "
                         "发布更新包 ＋ 交接位（随 `publishcenter.backupPath` 反推）；"
                         "「族内非最新 ＋ 账本已被更近的包取代 ＋ ≥N 天没动」的老交付包**直接删除**"
                         "（库外那份还须「同位新包已到位并复验」），默认 3、0=关闭")
    ap.add_argument("--only-a", action="store_true",
                    help="只跑 A 段浏览器缓存（A 段被跳过而重试时用：避免重扫 B/C、也避免把轮次记乱）")
    ap.add_argument("--clean-longrun", action="store_true",
                    help="显式清理长跑实例（连续占用 >3 小时）的缓存；缺省只报黄、不动它的缓存")
    ap.add_argument("--force", action="store_true", help="探测到占用也照清（危险，勿用）")
    args = ap.parse_args()

    stamp = dt.date.today().strftime("%Y%m%d")
    logpath = TMP / f"tidy_{stamp}.log"
    try:
        TMP.mkdir(parents=True, exist_ok=True)
        sys.stdout = Tee(logpath)          # 追加写：同一天多次运行都留痕，重试不冲掉首轮
    except OSError:
        pass
    now = time.time()
    cutoff_ts = now - args.keep_days * 86400
    preview_cutoff_ts = now - args.preview_days * 86400
    sw_cutoff_ts = now - args.sw_days * 86400
    today = dt.date.today().isoformat()
    state = load_state()
    reset_walk_errors()          # 1009（review M2）：本轮的「被跳过子树」计数从零起，见 note_walk_error

    total_before, root_sizes = root_child_sizes()      # 一遍全盘：总量 + 顶层明细（报告要用）

    print("\n" + "=" * 68)
    print(f"工作空间瘦身整理 {'【执行】' if args.apply else '【体检 · 不删任何文件】'}"
          f"{'（仅 A 段）' if args.only_a else ''}"
          f"   保留 预览{args.preview_days}/其它{args.keep_days}/SW{args.sw_days} 天   "
          f"{dt.datetime.now():%Y-%m-%d %H:%M:%S}")
    print(f"当前总占用 {fmt(total_before)}")
    print("=" * 68)

    reasons, notes, skip_prefixes, skip_all, _longrun = busy_info(
        hold_longrun=not (args.clean_longrun or args.force))
    if args.force and (reasons or skip_all):
        print("\n【A · 浏览器缓存】publish-pipeline/profiles")
        print("   ⚠ --force：忽略以下占用照清（不推荐）" + ("；" + "；".join(reasons) if reasons else ""))
        skip_prefixes, skip_all = [], False
    else:
        print("\n【A · 浏览器缓存】publish-pipeline/profiles")
        for n in notes:
            print(f"   （{n}）")
        if reasons:
            print("   占用（只让路这几个平台，其余照清）：" + "；".join(reasons))
        if _longrun:
            print("   ⚠ 长跑实例默认不动缓存（黄项）："
                  + "；".join(f"{k}（{v[1] / 60:.1f} 小时）"
                              for k, v in sorted(_longrun.items(), key=lambda x: -x[1][1])))
            print("     确实要清：加 --clean-longrun（--force 也会覆盖，危险）")

    a_found_n, a_val, a_held_n, a_held_sz, a_held_by = clean_profile_caches(
        args.apply, skip_prefixes, skip_all)
    if a_found_n == 0 and a_held_n == 0:
        print(" 无缓存目录可清")
    if a_found_n == 0 and a_held_n > 0:
        print(" ⏭ 本轮 A 段没清到任何东西（可清的缓存目录都落在被占用的平台上）")

    # A2 段与 A 段同族（都是浏览器自有缓存、都按 (企业, 平台) 让路），--only-a 重试时一起跑
    print(f"\n【A2 · Service Worker 缓存】profiles/**/Default/Service Worker/CacheStorage"
          f"（只清 ≥{args.sw_days} 天的内容，Service Worker 本体不动）")
    sw_found_n, sw_val, sw_held_n, sw_held_sz, sw_held_by = clean_sw_caches(
        args.apply, sw_cutoff_ts, skip_prefixes, skip_all)
    if sw_found_n == 0 and sw_held_n == 0:
        print(" 无够龄内容可清")
    elif sw_found_n == 0 and sw_held_sz == 0:
        # 让路的 CacheStorage 里也没有够龄内容 —— 别用下面那句「够龄内容都在被占用的平台上」误导
        print(f" 无够龄内容可清（{sw_held_n} 个 CacheStorage 因平台在用被让路，其中也没有 ≥{args.sw_days} 天的）")
    elif sw_found_n == 0:
        print(" ⏭ 本轮没清到任何东西（够龄内容都在被占用的平台上）")
    if args.apply:
        print(f" 已清 {sw_found_n} 个文件，释放 {fmt(sw_val)}")
    else:
        print(f" {sw_found_n} 个文件，{fmt(sw_val)}（超过 {args.sw_days} 天，可删）")

    print(f"\n【A3 · 客户端工具 scratch】.openchamber/screenshots + .playwright-mcp"
          f"（只清 ≥{PURGE_DAYS} 天的快照/日志，目录本身留着）")
    a3_n, a3_sz, a3_dirs = clean_client_tool_scratch(args.apply, PURGE_DAYS)
    if a3_dirs == 0:
        print(" 这两个目录都不存在")
    elif a3_n == 0:
        print(" 无够龄内容可清")
    elif args.apply:
        print(f" 已清 {a3_n} 个文件，释放 {fmt(a3_sz)}")
    else:
        print(f" {a3_n} 个文件，{fmt(a3_sz)}（超过 {PURGE_DAYS} 天，可删）")

    held_by = dict(a_held_by)
    for k, mb in sw_held_by.items():
        held_by[k] = held_by.get(k, 0.0) + mb

    b_n = b_sz = c_n = c_sz = 0
    archived, arch_size = [], 0
    arch_purge_n = arch_purge_sz = arch_prot = 0
    arch_guard_blocked = 0               # 1014：guard() 结构性拒删（与引用保护两道闸，折叠成一行）
    tmp_purge_n = tmp_purge_sz = tmp_prot = 0
    pkg_did = pkg_sz = pkg_kept = 0        # D 段（1013）：交付包留新清老
    # F5 ③ 的扫描面出参：`stats["examined"]` ＝该段本轮「看得见的条目数」（不计年龄），
    # 由各扫描函数写入；不传时函数行为与从前逐字节相同（既有调用点与测试零影响）。
    seg_st = {k: {} for k, _label in SEG_DEFS}
    segs_today = {}                    # F5：四段的 (ran, cand, did, gated, examined)，见 seg_idle_findings

    if not args.only_a:
        print("\n【B · 可再生渲染中间物】_pdf*/_pv/_preview*/_t*/__pycache__；"
              "1009 起扫描根＝临时文件/ ＋ 全仓同名目录（`REGEN_EXTRA_SKIP` 之外）"
              "＋ 产物库/** 里 `REGEN_DIR_RE` 同名目录（含嵌套层，不只 _preview*）")
        b_n, b_sz = clean_regen_dirs(args.apply, preview_cutoff_ts, stats=seg_st["b"])
        print(f" {b_n} 个文件，{fmt(b_sz)}" + ("（已删）" if args.apply else "（超过保留天数，可删）"))

        print("\n【C · 一次性临时物】临时文件/ 与 out/ 的截图、日志")
        c_n, c_sz = clean_loose_temp(args.apply, cutoff_ts, stats=seg_st["c"])
        print(f" {c_n} 个文件，{fmt(c_sz)}" + ("（已删）" if args.apply else "（超过保留天数，可删）"))

        print("\n【整理 · pipeline 根调试残留】归档到 _archive/（可回滚）")
        if not archive_pipeline_junk(args.apply, cutoff_ts, stamp):
            print(" 无")

        print("\n【整理 · 根目录 shell 重定向残留】")
        if clean_root_junk(args.apply) == 0:
            print(" 无")

        print("\n【整理 · 临时文件脚本归档】")
        archived, arch_size, kept_docs = archive_stale_scripts(
            args.apply, args.archive_scripts_days, stamp, stats=seg_st["scripts"])
        if not archived:
            print(f" 无 ≥{args.archive_scripts_days} 天未动的可归档脚本" if args.archive_scripts_days > 0
                  else " 未启用（加 --archive-scripts-days N 才搬，缺省只统计）")

        # 0918 用户定：两周期 7 天保留。归档路径先跑（脚本搬进 _archive 并 touch，
        # 从此刻起再享 7 天），然后才清两边的超期条目 —— 顺序不能反。
        print(f"\n【清除 · {args.purge_days} 天保留】_archive 与 临时文件 的超期条目"
              f"（0918 用户定；被规则文档/记忆点名的回滚路径与文件除外）")
        arch_purge_n, arch_purge_sz, arch_prot, arch_guard_blocked = purge_archive(
            args.apply, args.purge_days, stats=seg_st["archive"])
        tmp_purge_n, tmp_purge_sz, tmp_prot = purge_temp_deep(
            args.apply, args.purge_days, stats=seg_st["temp"])
        act = "（已清）" if args.apply else "（超过保留天数，可清）"
        print(f"  _archive：{arch_purge_n} 个文件 / {fmt(arch_purge_sz)}{act}"
              + (f"；引用保护 {arch_prot} 个" if arch_prot else "")
              + (f"；结构性拒删 {arch_guard_blocked} 个（上面那行有分组计数）" if arch_guard_blocked else ""))
        print(f"  临时文件：{tmp_purge_n} 个文件 / {fmt(tmp_purge_sz)}{act}"
              + (f"；引用保护 {tmp_prot} 个" if tmp_prot else ""))

        # D 段（1013 接线 0929「只留现行包，老包随手清」；1014 按用户指示扩到交接位、并改真删）：
        # 加这一段之前，交付包连三晚被本脚本自己的「大头」行报成全仓一半以上，却一个字节都没被清过。
        print(f"\n【D · 交付包留新清老】面＝工作空间 {'/ ＋ '.join(PACKAGE_DIRS)}/ ＋ 交接位"
              f"（`publishcenter.backupPath` 反推，现算＝{handoff_root() or '读不到 ⇒ 这一半本轮不跑'}）；"
              f"族内非最新、账本已被更近的包取代、且 ≥{args.package_days} 天没动的老包 → **真删**"
              f"（1014 用户定，无回收站兜底；账本读不到就整族不判）")
        pkg_did, pkg_sz, pkg_kept = clean_stale_packages(
            args.apply, args.package_days, stats=seg_st["pkg"], deleter=None)
        # 1106：介质面报黄（只报不删）。删除面一直只管 backupPath 那侧，盘上攒了多少老包
        # 从没被说过——1106 换盘当天清点旧盘才看见 22 个，这就是「少一个扫描面」的形状。
        seg_st["pkg_media"] = report_media_packages(min_days=args.package_days)

        report_only(len(archived), args.archive_scripts_days, total_before, root_sizes, kept_docs)

        # F5：四段的台账记录。`ran` 必须区分「跑了但没候选」与「本轮压根没启用/没跑」——
        # 后者若记成 0，连续性回放会把「没跑」读成「安静的一晚」，攒出假告警。
        # ⚠ B/C 两段的 cand 与 did 恒等（函数里资格判定时加、删除失败时减），所以它们
        #   只靠 ②「连续 N 晚没候选」兜底，不参与 ①「有候选却一个没动」。
        # `examined`（③ 扫描面的输入）＝该段本轮看得见的条目数，与 cand 的差别就是
        #   「够不够龄」这一层 —— 两者同时塌成 0 才说明是判据/扫描面坏了。
        segs_today = {
            "b":       {"ran": True, "cand": b_n, "did": b_n,
                        "examined": seg_st["b"].get("examined", 0)},
            "c":       {"ran": True, "cand": c_n, "did": c_n,
                        "examined": seg_st["c"].get("examined", 0)},
            "scripts": {"ran": args.archive_scripts_days > 0,
                        "cand": len(archived) + kept_docs,
                        "did": len(archived), "gated": kept_docs,
                        "examined": seg_st["scripts"].get("examined", 0)},
            "archive": {"ran": args.purge_days > 0,
                        "cand": arch_purge_n + arch_prot + arch_guard_blocked,
                        "did": arch_purge_n, "gated": arch_prot + arch_guard_blocked,
                        "examined": seg_st["archive"].get("examined", 0)},
            "temp":    {"ran": args.purge_days > 0,
                        "cand": tmp_purge_n + tmp_prot,
                        "did": tmp_purge_n, "gated": tmp_prot,
                        "examined": seg_st["temp"].get("examined", 0)},
            # D 段：gated＝被四道闸里任一挡住的（族内最新号／账本没覆盖／交接位那道复验闸）；
            # 「够新(<package-days)」的那些不进 cand（与 B/C 的年龄线同理，只算扫描面）。cand = did + gated。
            "pkg":     {"ran": args.package_days > 0,
                        "gated": (_pkg_gate :=
                                  sum(seg_st["pkg"].get("verdicts", {}).get(v, 0)
                                      for v in ("keep-current", "keep-ledger", "keep-handoff"))),
                        "cand": pkg_did + _pkg_gate,
                        "did": pkg_did,
                        "examined": seg_st["pkg"].get("examined", 0)},
        }

    # ---- 静默失效探测：A 段连续几晚没清到东西 ----
    # 「本轮算不算干了活」见 a_segment_worked：清到了东西，或盘上根本没有被别人占住的目录。
    a_ran = a_segment_worked(a_found_n, a_held_n)
    streak = a_skip_streak(read_history(), today, a_ran)
    if streak >= A_SKIP_WARN_NIGHTS:
        print(f"\n⚠ 告警：A 段已连续 {streak} 晚没清到浏览器缓存 —— "
              + ("探测不到 chrome 进程状态，整段在保守让路（原因见上面的探测失败说明）；"
                 if skip_all else
                 "常见原因是平台实例长期占用（检查是否有实例没被空闲回收，config.json 的 idleCloseMin=30 分钟）；")
              + "这类「安全闸写宽了不报错、只是不干活」的失效不该被当成正常运行。")

    # ---- 静默失效探测（0917 补）：单个 (企业, 平台) 连续几晚被让路 ----
    # 整段级告警看不见它：别的平台每晚照清、a_ran 恒为 true，这个平台的缓存只涨不清。
    held_warn = {k: v for k, v in held_streaks(read_history(), today, held_by).items()
                 if v[0] >= A_HELD_WARN_NIGHTS}
    if held_warn:
        print(f"\n⚠ 告警：以下 (企业, 平台) 已连续 ≥{A_HELD_WARN_NIGHTS} 晚被让路，缓存只涨不清：")
        for k, (nights, mb) in sorted(held_warn.items(), key=lambda x: -x[1][1]):
            print(f"    {k}：连续 {nights} 晚，累计 {mb:.1f} MB 未清 —— "
                  f"查它是不是每晚 0 点都还在跑（idleCloseMin 或收尾没关实例）。")

    # ---- 静默失效探测（0920 补 · 0928 用户定扩成两路证据）：疑似残留实例点名 ----
    # 「让路」本身是安全闸在正常工作，但占着的可能是个**没人管的残留窗口**：
    # ①那次发布没收尾（残锁 30 分钟以上没续期、持有进程已退出）；
    # ②压根没有管线锁、只有 Chrome 自带的 0 字节 Profile.lock，却无锁无新鲜心跳地占了 >2 小时
    #   （0927 实测：一次性修复脚本 工具脚本/repair-example_d-0927.js 留下停在顺企网产品表单页的
    #   窗口 ⇒ ①那路永不响、只能靠「连续 ≥3 晚被让路」间接暴露，每晚让路 55.3 MB）。
    # ⚠ 只报告、不擅自放行清理（进程真占着 user-data-dir，清了会打断它）—— 请人工关。
    _started_at = chrome_instance_started() if held_by else None
    _pages = chrome_instance_pages() if held_by else None
    # 1009：>3h「不再让路」的长跑实例不在 held_by 里，但它们要用**同一份**进程探测数据
    if _longrun:
        if _started_at is None:
            _started_at = chrome_instance_started()
        if _pages is None:
            _pages = chrome_instance_pages()
    _live, _dead = hold_evidence(held_by, started_map=_started_at, pages=_pages)
    # 1009：0920 授权的「连续占用 >3 小时不再让路」曾把长跑实例从 held_by 里摘了出去，而上面这台
    #   探测器遍历的就是 held_by ⇒ 第③类告警对「忘关 10 小时的后台窗口」**按构造不可能响**
    #   （1009 实测：示例企业A/shunqi 无头实例占用 627 分钟、停在顺企网后台登录页，⚠ 告警区 0 行）。
    #   1208 起长跑实例默认也让路（只报黄、不动缓存）⇒ 它们会随 held_by 进「连续 ≥3 晚被让路」计数；
    #   这里仍把 `longrun` **单独**喂一次同一个 hold_evidence()，保证 `--clean-longrun` 轮次也照探。
    # ⚠ 只报告：绝不据此放行清理（让路判据仍归 busy_info）。
    #   断言＝test_tidy_busy_gate.py 第 13 节，条数现算：grep -c "^_chk13("。
    #   体量按 profile 目录现算，只为报告那一行好看（长跑实例本来就只在真有实例时才进这个字典）。
    _longrun_mb = {}
    for _k in _longrun:
        _ent, _, _plat = _k.partition("/")
        _longrun_mb[_k] = round(dir_size(PROFILES / _ent / _plat) / 1048576.0, 1)
    _dead_lr = (hold_evidence(_longrun_mb, started_map=_started_at, pages=_pages)[1]
                if _longrun_mb else {})
    # 1009 review I1：长跑那一路的行**并进上面那个「⚠ 告警：」块**，不再是裸的一行。
    #   裸行的下场＝00:00 的转写合同（只搬 `⚠ 告警：`／`ℹ` 两类行）允许报告不念它，探测白做。
    #   行清单与契约都在 `residual_instance_warning_lines()`（同键已被常规那路点名的不重复念）。
    _lr_rows = {k: (ev, mb, _longrun[k][1]) for k, (ev, mb) in _dead_lr.items()}
    for _ln in residual_instance_warning_lines(_dead, _lr_rows):
        print(_ln)

    # ---- 静默失效探测（0920 补，F5）：B / C / 脚本归档 / 7 天保留 四段 ----
    # 这四段此前**没有任何探测器**：判据哑了报告同样只显示「0 个」，与「真的没有」长得一样
    # （0920 实测 `_archive` 880 个够龄条目 100% 被引用保护挡住，报告只写「引用保护 880 个」）。
    _seg_find = seg_idle_findings(read_history(), today, segs_today)
    _blk = [f for f in _seg_find if f["kind"] == "blocked"]
    _blk_new, _blk_old = [f for f in _blk if f["nights"] == 1], [f for f in _blk if f["nights"] > 1]
    _idl = [f for f in _seg_find if f["kind"] == "idle"]
    if _blk_new:
        print(f"\n⚠ 告警：以下分级本轮有 ≥{SEG_BLOCK_MIN_CAND} 个够龄候选、却一个都没动"
              f"—— 保护/让路判据可能把整段挡死了：")
        for f in _blk_new:
            print(f"    {f['label']}：够龄候选 {f['cand']} 个，一个没动"
                  f"（被保护/让路挡住 {f['gated']} 个）")
        print("    保护判据宁滥勿缺（宁可留着不删），但整批都被挡住＝这一段实际不干活 —— "
              "对照 规范/工作空间瘦身整理.md 的判据确认是不是写宽了。")
    if _blk_old:      # 形态已持续：只留一行，别晚晚复读（告警洪水的反面同样没用）
        print("\nℹ 以下分级仍保持「够龄候选全被挡住」，与前一晚相同（不重复告警）：")
        for f in _blk_old:
            print(f"    {f['label']}：够龄候选 {f['cand']} 个 / 被挡 {f['gated']} 个"
                  f"（连续 {f['nights']} 晚）")
    if _idl:
        print(f"\n⚠ 告警：以下分级已连续 ≥{SEG_IDLE_WARN_NIGHTS} 晚"
              f"「既没够龄候选、也没清到东西」—— 扫描面（目录/正则/扩展名）可能已失效：")
        for f in _idl:
            print(f"    {f['label']}：连续 {f['nights']} 晚")
        print("    这四段的输入都是工作空间日常产出（截图/日志/脚本/归档件），"
              "每晚都有新文件跨过保留阈值 —— 连着这么多晚一个候选都没有不正常。")

    # ---- 静默失效探测（0920 晚补，F5 ③）：扫描面归零 / 骤降 —— **当晚报** ----
    # ①② 要攒够候选（20 个）或攒够晚数（7 晚）才响，判据写错的第一晚看不见；
    # 这一层比的是「本轮看得见的条目数」与「前几晚最多的一晚」——判据一改窄，当晚就塌。
    _srf = [f for f in _seg_find if f["kind"] == "surface"]
    _srf_new = [f for f in _srf if f["nights"] == 1]
    _srf_old = [f for f in _srf if f["nights"] > 1]
    if _srf_new:
        print(f"\n⚠ 告警：以下分级的**扫描面**本轮归零或骤降"
              f"（判据多半被改窄了 —— 目录名/正则/扩展名/扫描根）：")
        for f in _srf_new:
            what = "一个都没看见" if f["mode"] == "zero" else "骤降"
            print(f"    {f['label']}：本轮只看得到 {f['examined']} 个（{what}），"
                  f"前 {SEG_SURFACE_BASE_NIGHTS} 晚最多 {f['base']} 个")
        print("    与「今晚本来就没有」的区别就在这一项：`cand` 归零是两者共有的表现，"
              "但扫描面归零/塌到 1/5 说明**扫描自己坏**了 —— "
              "对照 规范/工作空间瘦身整理.md「静默失效探测」条逐项核判据。")
    if _srf_old:
        print("\nℹ 以下分级仍保持「扫描面归零/骤降」，与前一晚相同（不重复告警）：")
        for f in _srf_old:
            print(f"    {f['label']}：本轮 {f['examined']} 个 / 基线最多 {f['base']} 个"
                  f"（连续 {f['nights']} 晚）")

    # 1009（review M2）：`os.walk` 被跳过的子树——计数非零就单打一行 ⚠，绝不折进上面那些正常输出
    _walk_warn = walk_error_warning()
    if _walk_warn:
        print(_walk_warn)

    if args.apply:
        append_history({
            "ts": dt.datetime.now().isoformat(timespec="seconds"),
            "date": today,
            "only_a": args.only_a,
            "a_ran": a_ran,
            "a_found": a_found_n,
            "a_freed": a_val,
            "a_held": a_held_n,
            "a_held_mb": round(a_held_sz / 1048576, 1),
            "a_held_by": {k: round(v, 1) for k, v in held_by.items()},
            "sw_found": sw_found_n,
            "sw_freed": sw_val,
            "sw_held": sw_held_n,
            "sw_held_mb": round(sw_held_sz / 1048576, 1),
            "a_skip_all": bool(skip_all),
            "a_streak": streak,
            "b_freed": b_sz,
            "c_freed": c_sz,
            "scripts_archived": len(archived),
            "scripts_archived_bytes": arch_size,
            "archive_purged": arch_purge_n,
            "archive_purged_mb": round(arch_purge_sz / 1048576, 1),
            "archive_protected": arch_prot,
            "temp_purged": tmp_purge_n,
            "temp_purged_mb": round(tmp_purge_sz / 1048576, 1),
            "temp_protected": tmp_prot,
            "pkg_purged": pkg_did,             # D 段：交付包真删的个数（1104 起不走回收站，无按名取回）
            "pkg_media": seg_st.get("pkg_media", {}),   # D 段介质面（1106）：只报不删的老包统计
            "pkg_purged_mb": round(pkg_sz / 1048576, 1),
            "pkg_kept": pkg_kept,              # 被三条闸留下的判定条数（现行包/够新/账本没覆盖）
            "segs": segs_today,          # F5：四段的 (ran, cand, did, gated, examined)，跨晚回放/扫描面判定用
            "total_before": total_before,
        })
        state["last_run"] = dt.datetime.now().isoformat(timespec="seconds")
        save_state(state)

    total_after = dir_size(ROOT)
    print("\n" + "=" * 68)
    if args.apply:
        print(f"完成：{fmt(total_before)} → {fmt(total_after)}   本次释放 {fmt(total_before - total_after)}")
        if a_held_n:
            print(f"A 段：清 {a_found_n} 个 / 让路 {a_held_n} 个（{fmt(a_held_sz)}，平台在用）")
        if sw_found_n or sw_held_n:
            print(f"A2 段：清 {sw_found_n} 个 / 让路 {sw_held_n} 个（{fmt(sw_held_sz)} 够龄内容）")
        if archived:
            print(f"脚本归档：{len(archived)} 个（{fmt(arch_size)}，搬到 _archive/，未删）")
        if arch_purge_n or tmp_purge_n:
            print(f"7 天保留：_archive 清 {arch_purge_n} 个 / {fmt(arch_purge_sz)}，"
                  f"临时文件 清 {tmp_purge_n} 个 / {fmt(tmp_purge_sz)}"
                  f"（引用保护 {arch_prot + tmp_prot} 个）")
        if pkg_did:
            print(f"D 段：老交付包真删 {pkg_did} 个 / {fmt(pkg_sz)}（不可按名取回，退路＝重新打包；"
                  f"现行包与四道闸挡住的 {pkg_kept} 个保留）")
    else:
        print(f"体检完成（未删任何文件）。本轮可释放约 "
              f"{fmt(a_val + sw_val + b_sz + c_sz + pkg_sz)}；加 --apply 执行。")
    print(f"报告：{logpath}（追加写，同一天的多次运行都在这个文件里）")
    print("=" * 68)
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # 定时任务里不要把异常吞掉
        print(f"⛔ 瘦身脚本异常: {e}")
        import traceback
        traceback.print_exc()
        sys.exit(1)
