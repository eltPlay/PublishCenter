# -*- coding: utf-8 -*-
"""瘦身脚本 A 段安全闸 + 让路粒度的回归测试。

用法：
    runtime\\python\\python.exe publish-pipeline\\scripts\\test_tidy_busy_gate.py

覆盖：
  1. 「谁算占用」的判据 —— 必须认自家 profile、不认 GEO 官网那个 .workbuddy/chrome-profile-geo
     （0913 的 bug 就是这里判反了，A 段连续两晚被误跳过）
  2. 让路粒度 —— 必须是 (企业, 平台) 级，不能「一个实例在跑就全跳过」
     （0912/0913 两晚视频号在发布 ⇒ 269 个缓存目录一个没清、整晚颗粒无收）
  3. 锁阈值与 lib/publock.js 一致（否则会出现 publock 认为锁可接管、瘦身脚本还在让路的分歧）
  4. 静默失效探测的判据（第 6/7 节）——0917 的 held_streaks、0920 修正的三处：
     a_skip_streak 计入当天首轮、held_streaks 遇旧版台账缺 a_held_by 时中止回放、
     「没活可干 ≠ 没干活」（a_segment_worked）、hold_evidence 的残留实例点名（0920 只凭残锁一路，
     0928 用户定后扩成两路——第二路见下面的第 8 项）
  8. 疑似残留实例的**第二路证据**（第 12 节，0928 用户定）——无未过期锁＋无 15 分钟内心跳＋进程
     连续占用 >RESIDUAL_HOLD_MIN(120) 分钟 ⇒ 点名；页面 URL 只作标注（命中后台表单特征就写出来），
     取不到页面信息必须明写「取不到」、不许冒充「没问题」；仍**只报告、不放行清理**
  5. B/C/脚本归档/7 天保留 四段的探测器（第 8 节，F5）——「有候选却一个没动」+「连续
     N 晚既没候选也没干活」，以及「本轮没跑 ≠ 跑了但没候选」（--only-a 轮不许攒假告警）
  6. 长跑实例「>3 小时」（第 10 节）——含阈值边界 179/181 与「取不到启动时刻必须
     退回让路」；0928 起断言只认本例那一个目录，别例平台的真实锁/心跳不许替它判绿或判红。
     1208 用户改判：长跑实例**默认也让路**（只报黄、不动缓存），显式 `--clean-longrun` 才清
  7. 上面那条的**输入探针本身**（第 11 节，0928 补）——chrome 启动时刻解析：合成语料证明
     区域格式必被判负、真调 PowerShell 证明管线没断、源码断言防格式串被改回裸 `.ToString()`。
     来历：第 10 节一直用打桩喂字典，真解析坏了四晚（0925~0928）测试仍然全绿。
  9. 第 6 项那条安全阀的**探测面**（第 13 节，1009 用户批准；1208 改判后仍适用）——长跑实例在
     1208 前被摘出 `held_by`，而「疑似残留实例」探测器遍历的就是 `held_by` ⇒ 它对「忘关 10 小时
     的后台窗口」按构造不可能响（1009 实测：示例企业A/shunqi 占 627 分钟、⚠ 告警区 0 行）。现在
     `busy_info()` 多返回第 5 个值 `longrun`、main 把它**单独**喂给同一个 `hold_evidence()`，行清单
     出自 `residual_instance_warning_lines()`——长跑那行「疑似残留实例（长跑未让路）」与常规那一路
     **共用同一个「⚠ 告警：」块**（1009 review I1：裸行不在 00:00 的转写合同里，报告可合规地不念）；
     只报告、不放行清理。1208 起默认也进 `prefixes`（因此会进 `a_held_by`），`--clean-longrun`
     轮次不进。
     末尾两条＝变异体夹具自检 ＋「删掉记录 longrun 那行本节必须判负」；本节条数不写死（现算
     `grep -c "^_chk13(" publish-pipeline/scripts/test_tidy_busy_gate.py`），这两条连同台账/接线的源码
     断言一起证明本节不是空跑（1009 review 抓到过一条锚错的源码断言＝绿得毫无意义）。
"""
import contextlib
import datetime as dt          # 0920：第 10 节「长跑实例让路」要造启动时刻
import importlib.util
import io
import os
import subprocess          # 0928：第 11 节要真调一次 PowerShell（探针不许只吃打桩）
import sys

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location("tidy", os.path.join(HERE, "tidy_workspace.py"))
tidy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tidy)

fails = []

print("=== 1. 正在运行的 chrome 实例 user-data-dir ===")
try:
    dirs = tidy.chrome_user_data_dirs()
    print("  取到 %d 个" % len(dirs))
    for d in sorted(set(dirs)):
        print("   %s  →  算占用我们的 profile? %s" % (d, tidy.dir_under_profiles(d)))
    if any(tidy.dir_under_profiles(d) for d in dirs):
        print("  ⚠ 现在真有实例在用我们的 profile（那几个平台会让路，属正确行为）")
except Exception as e:
    print("  取进程失败: %r（此时会整段保守让路，仍安全）" % (e,))
    fails.append("chrome_user_data_dirs 抛异常")

print("\n=== 2. 判据正负例（纯字符串，不依赖当前进程状态）===")
# 0922 M0：原来把工作空间根写成字面量 D:/path/to/workspace —— 副本/改名后本测试会整片判负
#   （被测函数判的是「在不在本空间的 profiles 下」，夹具却钉着老空间的路径）。改由 wsroot 反推。
sys.path.insert(0, HERE)
from wsroot import WS_ROOT as _WS

cases = [
    (r"C:/Users/user\.workbuddy\chrome-profile-geo", False, "GEO 官网实例（反斜杠写法）"),
    (r"C:/Users/user/.workbuddy/chrome-profile-geo", False, "GEO 官网实例（正斜杠写法）"),
    (str(_WS / "publish-pipeline" / "profiles" / "示例企业A" / "channels"), True, "我们的视频号实例"),
    (str(_WS / "publish-pipeline" / "profiles" / "示例企业B" / "yidian"), True, "我们的示例企业B一点号实例"),
    (str(tidy.PROFILES), True, "profiles 根（骨架）"),
    (str(_WS / "publish-pipeline" / "profilesX" / "示例企业A"), False, "同前缀干扰目录必须不认"),
    (str(_WS / "chrome-win64"), False, "便携 Chrome 目录"),
]
for path, want, label in cases:
    got = tidy.dir_under_profiles(path)
    if got != want:
        fails.append("%s: 期望 %s 实得 %s" % (label, want, got))
    print("  %s  期望 %-5s 实得 %-5s  %s" % ("OK  " if got == want else "FAIL", want, got, label))

# 0916 新增：A 段扫描范围已扩到 profiles 之外的 profile 根（临时文件\bjh-prof 这类），
# 忙判必须同步覆盖，否则会把「正在用的」实例缓存删掉。这条正例就是为它加的。
print("\n=== 2b. profiles 之外的 profile 根：忙判必须覆盖（0916 新增）===")
extras = tidy.extra_profile_roots()
print("  发现工作空间内其它 profile 根 %d 个：%s" % (
    len(extras), ", ".join(str(p.relative_to(tidy.ROOT)) for p in extras) or "（无）"))
if not extras:
    print("  ⚠ 当前没找到这类目录 —— 拿合成路径验证判据本身")
    synth = tidy.TMP / "_synth_prof"
    (synth / "Default").mkdir(parents=True, exist_ok=True)
    extras = tidy.extra_profile_roots()
    made = True
else:
    made = False
for root in extras:
    inside = root / "Default" / "Cache"
    outside = tidy.ROOT / "chrome-win64" / "x"
    for path, want, label in [(str(inside), True, "我们扩扫的 profile 根内: %s" % root.name),
                              (str(outside), False, "工作空间内但非 profile")]:
        got = tidy.dir_under_our_profile(path) is not None
        if got != want:
            fails.append("%s: 期望 %s 实得 %s" % (label, want, got))
        print("  %s  期望 %-5s 实得 %-5s  %s" % ("OK  " if got == want else "FAIL", want, got, label))
    break
if made:
    import shutil as _sh
    _sh.rmtree(str(tidy.TMP / "_synth_prof"), ignore_errors=True)
    print("  （合成目录已清理）")

print("\n=== 3. 让路粒度必须是 (企业, 平台) 级，不能一票否决 ===")
with contextlib.redirect_stdout(io.StringIO()):
    n_all, val_all, _held_all, _sz_all, _by_all = tidy.clean_profile_caches(apply=False)
print("  不跳过任何平台时可清：%d 个目录 / %s" % (n_all, tidy.fmt(val_all)))
# 找一个**既有缓存、跳过它之后其余也还有缓存**的候选，才能证明「让路一个、其余照清」。
# ⚠ 别退回「随便挑第一个带缓存的企业」：刚跑完一轮 --apply 之后，盘上剩下的缓存可能
#   只属于同一个企业（0917 实测：清完只剩示例企业A那 18 个），那时旧写法会误报「一票否决」。
owners = []
for base in [tidy.PROFILES] + tidy.extra_profile_roots():
    if not base.is_dir():
        continue
    for ent in sorted(p for p in base.iterdir() if p.is_dir()):
        if any(p.is_dir() for p in ent.rglob("Cache")) or any(p.is_dir() for p in ent.rglob("Cache_Data")):
            owners.append(ent)
target = None
for cand in owners:
    with contextlib.redirect_stdout(io.StringIO()):
        n_skip, val_skip, held_n, held_sz, held_by = tidy.clean_profile_caches(
            apply=False, skip_prefixes=[cand])
    if held_n > 0 and 0 < n_skip < n_all:
        target, (n_skip, val_skip, held_n, held_sz, held_by) = cand, (n_skip, val_skip, held_n, held_sz, held_by)
        break
if n_all == 0 or not owners:
    print("  （当前没有缓存目录可清，粒度用例跳过 —— 不算失败）")
elif target is None:
    print("  （盘上剩下的缓存都集中在同一个企业下：让路它＝全清、让它＝全让，"
          "本轮演示不了粒度 —— 跳过不算失败；跑一轮 --apply 让缓存重新长出来即可恢复该用例）")
    print("     候选：%s" % ", ".join(p.name for p in owners))
else:
    print("  只让路「%s」时可清：%d 个 / %s；让路 %d 个 / %s"
          % (target.name, n_skip, tidy.fmt(val_skip), held_n, tidy.fmt(held_sz)))
    print("  台账里的让路键（a_held_by）：%s" % (held_by or "{}"))
    if held_n <= 0:
        fails.append("跳过 %s 后却没有任何目录被判为让路 —— 粒度没生效" % target.name)
    print("  OK    让路一个企业后其余仍照清（全量 %d → %d），粒度生效" % (n_all, n_skip))
    # 0917：让路必须能说出「是谁被让路」——台账 a_held_by 就靠这句
    if held_by and not all("/" in k for k in held_by):
        fails.append("held_platform_key 没折成 企业/平台 形态: %s" % list(held_by))
    elif held_by:
        print("  OK    让路键是 企业/平台 形态，台账能指名道姓")
    if held_by and abs(sum(held_by.values()) - round(held_sz / 1048576, 1)) > 0.05 * max(1, len(held_by)) + 0.05:
        fails.append("a_held_by 体积合计（%.1f MB）与 a_held_mb（%.1f MB）对不上"
                     % (sum(held_by.values()), held_sz / 1048576))
    else:
        print("  OK    a_held_by 体积合计与 a_held_mb 一致（各键取整误差 ≤0.05×%d 个键）"
              % max(1, len(held_by)))
    # 让路键的「单个平台也能折出来」这条判据不依赖盘上数据，单独用合成路径钉住
    synth = tidy.PROFILES / "某企业" / "某平台" / "Default" / "Cache"
    if tidy.held_platform_key(synth) != "某企业/某平台":
        fails.append("held_platform_key 合成用例错: %s" % tidy.held_platform_key(synth))
    else:
        print("  OK    合成用例：profiles\\某企业\\某平台\\… 折成「某企业/某平台」")

print("\n=== 4. busy_info() 实况 ===")
reasons, notes, prefixes, skip_all, longrun = tidy.busy_info()
print("  需要让路的占用: %s" % (reasons or "无 —— A 段会正常执行"))
print("  放行说明: %s" % (notes or "无"))
print("  让路前缀: %s" % ([str(p) for p in prefixes] or "无"))
print("  整段让路兜底: %s" % skip_all)
print("  长跑实例（>3h）: %s —— 默认也让路/只报黄；--clean-longrun 才清（1009 新增第 5 个返回值）" % ({k: round(v[1]) for k, v in longrun.items()} or "无"))
if skip_all and reasons:
    print("  （探测不到进程状态时整段让路，属预期兜底）")
for p in prefixes:
    if not tidy.path_under(p, tidy.PROFILES):
        fails.append("让路前缀跑到 profiles 之外了: %s" % p)

print("\n=== 5. 锁 / 心跳阈值与 publock·driver 一致性 ===")
print("  LOCK_TTL_MS=%d (期望 1800000)  LOCK_HEARTBEAT_MS=%d (期望 60000)"
      % (tidy.LOCK_TTL_MS, tidy.LOCK_HEARTBEAT_MS))
if tidy.LOCK_TTL_MS != 30 * 60 * 1000 or tidy.LOCK_HEARTBEAT_MS != 60 * 1000:
    fails.append("锁阈值与 lib/publock.js 不一致")
# 0918：心跳 TTL 三处必须同口径（瘦身 / lib/driver.js 的 PUBLISH_HEARTBEAT_TTL_MS / lib/idle-close.js）。
# 原来瘦身脚本写死 1 小时、比那两处宽 4 倍 —— 被强杀进程留下的残心跳会让 A 段白等 45 分钟。
print("  HEARTBEAT_TTL_MS=%d (期望 900000)" % tidy.HEARTBEAT_TTL_MS)
if tidy.HEARTBEAT_TTL_MS != 15 * 60 * 1000:
    fails.append("心跳 TTL 与 driver.js 的 PUBLISH_HEARTBEAT_TTL_MS 不一致（应 15 分钟）")
# ⚠ 0920 订正：心跳 TTL 的**唯一正本**已收敛到 lib/heartbeat.js（driver.js 与 idle-close.js
# 都改成 `require('./heartbeat')` 取同一份）。原来这里按「两个文件里各有一行字面量」断言，
# 收敛之后两处字面量都不存在了 ⇒ 测试结果**假红**（值其实还是 15 分钟，没漂）。
# 断言改成「正本值对 + 另外两处确实从正本取」，既能守住同口径、也不会被单一来源重构误伤。
_hb = (tidy.ROOT / "publish-pipeline" / "lib" / "heartbeat.js").read_text(encoding="utf-8")
_drv = (tidy.ROOT / "publish-pipeline" / "lib" / "driver.js").read_text(encoding="utf-8")
_idle = (tidy.ROOT / "publish-pipeline" / "lib" / "idle-close.js").read_text(encoding="utf-8")
if "HEARTBEAT_TTL_MS = 15 * 60 * 1000" not in _hb:
    fails.append("lib/heartbeat.js（唯一正本）的心跳 TTL 不再是 15 分钟 —— 三处口径已漂，需同步")
if "require('./heartbeat')" not in _drv:
    fails.append("driver.js 没再从 lib/heartbeat.js 取 TTL —— 各自写死会让三处口径再漂")
if "require('./heartbeat')" not in _idle:
    fails.append("idle-close.js 没再从 lib/heartbeat.js 取 TTL —— 各自写死会让三处口径再漂")
print("  %s  三处（瘦身 / driver / idle-close）心跳 TTL 同为 15 分钟"
      % ("OK  " if tidy.HEARTBEAT_TTL_MS == 15 * 60 * 1000 else "FAIL"))

print("\n=== 6. 单平台连续被让路的告警判据（0917 补）===")
# 盲区：整段级告警（a_skip_streak）看的是「今晚有没有清到任何东西」。某个平台若每晚
# 23:00 都恰好在发布，它会被永久让路，而别的平台每晚照清、a_ran 恒为 true ⇒ 告警永不响。
hist = [
    {"date": "2026-09-14", "a_ran": True, "a_held_by": {"示例企业B/weibo": 13.6}},
    {"date": "2026-09-15", "a_ran": True,
     "a_held_by": {"示例企业B/weibo": 12.0, "示例企业A/baijiahao": 5.0}},
    {"date": "2026-09-16", "a_ran": True, "a_held_by": {"示例企业B/weibo": 11.5}},
]
st = tidy.held_streaks(hist, "2026-09-17", {"示例企业B/weibo": 10.0})
weibo = st.get("示例企业B/weibo")
for label, cond in [
    ("连续 4 晚被让路（14/15/16 + 今天）", bool(weibo) and weibo[0] == 4),
    ("累计未清 47.1 MB（13.6+12.0+11.5+10.0）", bool(weibo) and abs(weibo[1] - 47.1) < 0.05),
    ("达到告警阈值（≥%d 晚）" % tidy.A_HELD_WARN_NIGHTS, bool(weibo) and weibo[0] >= tidy.A_HELD_WARN_NIGHTS),
    ("只被让路 1 晚的平台不告警（示例企业A/baijiahao 只在 0915）", "示例企业A/baijiahao" not in st),
]:
    if not cond:
        fails.append("held_streaks: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

# 断链：0916 那天整个 a_held_by 缺失（旧版台账或没跑），链条必须断在今天
st2 = tidy.held_streaks([{"date": "2026-09-16", "a_ran": True}], "2026-09-17",
                        {"示例企业B/weibo": 10.0})
cond = st2 == {}
if not cond:
    fails.append("held_streaks: 前一天的记录缺 a_held_by 时链条没断（实得 %r）" % (st2,))
print("  %s  前晚没有 a_held_by 时链条断掉（不会拿旧数据凑连击）" % ("OK  " if cond else "FAIL"))

# 日期不连续（跳过日没跑）也必须断链，不能跨过去累加
st3 = tidy.held_streaks([{"date": "2026-09-14", "a_held_by": {"X/y": 9.9}}], "2026-09-17",
                        {"X/y": 9.9})
cond = st3 == {}
if not cond:
    fails.append("held_streaks: 中间隔了没跑的晚上仍累加（实得 %r）" % (st3,))
print("  %s  日期不连续时不累加" % ("OK  " if cond else "FAIL"))

print("\n=== 7. 静默失效探测的三处判据修正（0920）===")
# 7.1 a_skip_streak：本轮实得必须传进来。旧版要求「台账里已有今天那行」才计数，而它在
#     append_history() 之前调用 ⇒ 每天第一轮恒算成 1（< 阈值 2）⇒ 每天只跑一轮时永不告警
#     （0920 实测：真实连 4 晚，首轮台账记 1）。用例即 0920 的真实形状：09-18/09-19 都没清到。
_hist_a = [{"date": "2026-09-18", "a_ran": False}, {"date": "2026-09-19", "a_ran": False}]
_first_round = tidy.a_skip_streak(_hist_a, "2026-09-20", False)
for label, cond in [
    ("当天首轮就计入今天（09-18/19/20 连 3 晚，达到阈值 2）", _first_round == 3),
    ("今天清到东西 ⇒ 归零，不误报", tidy.a_skip_streak(_hist_a, "2026-09-20", True) == 0),
    ("台账里已有今天那行时不会把今天重复计一遍（仍为 3，不是 4）",
     tidy.a_skip_streak(_hist_a + [{"date": "2026-09-20", "a_ran": False}], "2026-09-20", False)
     == _first_round),
    ("当天早先那轮清到过 ⇒ 今晚不算消极（同一天多轮，如 --only-a 重试）",
     tidy.a_skip_streak(_hist_a + [{"date": "2026-09-20", "a_ran": True}], "2026-09-20", False) == 0),
    ("日期不连续时不跨过去累加",
     tidy.a_skip_streak([{"date": "2026-09-17", "a_ran": False}], "2026-09-20", False) == 1),
]:
    if not cond:
        fails.append("a_skip_streak: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

# 7.2 held_streaks：回放到「某晚没有 a_held_by 明细」（0917 之前的旧版台账）时必须**中止**，
#     不能当成「没被让路」——那会把从今天往回数出的累计值整条丢掉，等于平台级告警永不触发。
#     下面是 0920 真实台账的形状（09-16 那两行没有 a_held_by，09-17~0919 有）。
_hist_b = [
    {"date": "2026-09-16", "a_ran": True},
    {"date": "2026-09-17", "a_held_by": {"示例企业A/toutiao": 159.7}},
    {"date": "2026-09-18", "a_held_by": {"示例企业A/toutiao": 57.1}},
    {"date": "2026-09-19", "a_held_by": {"示例企业A/toutiao": 65.9}},
]
st = tidy.held_streaks(_hist_b, "2026-09-20", {"示例企业A/toutiao": 103.9})
for label, cond in [
    ("真实台账形状：连 4 晚（09-17~0920）被让路，不被 09-16 的旧版台账清空",
     st.get("示例企业A/toutiao", (0,))[0] == 4),
    ("累计 386.6 MB（159.7+57.1+65.9+103.9）",
     abs(st.get("示例企业A/toutiao", (0, 0))[1] - 386.6) < 0.05),
    ("今天已没被让路 ⇒ 不报（链已结束，不是「现在还清不到」）",
     tidy.held_streaks(_hist_b, "2026-09-20", {}) == {}),
    ("链断在今天之前也照样定稿，不会被更旧记录复活",
     tidy.held_streaks([{"date": "2026-09-18", "a_held_by": {"X/y": 9.0}},
                        {"date": "2026-09-19", "a_held_by": {"Z/w": 9.0}}],
                       "2026-09-20", {"X/y": 9.0}) == {}),
]:
    if not cond:
        fails.append("held_streaks(0920): " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

# 7.3 a_ran 口径：安静夜晚（盘上没有被占住的目录）算干了活，别攒成假告警
for label, cond in [
    ("清到了东西 ⇒ 算干活", tidy.a_segment_worked(12, 3) is True),
    ("没得清也没被占（盘上就是空的）⇒ 算干活，不算消极", tidy.a_segment_worked(0, 0) is True),
    ("可清的都被占住了 ⇒ 才是「没干活」", tidy.a_segment_worked(0, 9) is False),
]:
    if not cond:
        fails.append("a_segment_worked: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))
# 判据只许有一处实现：main 里若又写回 `a_found_n > 0`，这条会红
_tidy_src = (tidy.ROOT / "publish-pipeline" / "scripts" / "tidy_workspace.py").read_text(encoding="utf-8")
cond = "a_ran = a_segment_worked(a_found_n, a_held_n)" in _tidy_src and '"a_ran": a_ran,' in _tidy_src
if not cond:
    fails.append("main 里没有走 a_segment_worked（判据被写回去了）")
print("  %s  main 与台账都用同一个 a_ran 判据" % ("OK  " if cond else "FAIL"))

# 7.4 lock_is_stale：让路判据与残留实例判据共用同一份残锁口径
if tidy.pid_alive(999999):
    print("  ⚠ 本机探测不到不存在的 PID 999999（pid_alive 返回 True），跳过「持有进程已退出」那条")
else:
    for label, cond in [
        ("超过 TTL（30 分钟未续期）⇒ 判残", tidy.lock_is_stale({"pid": os.getpid()}, tidy.LOCK_TTL_MS + 1) is True),
        ("心跳停摆 3 分钟 + 持有进程已退出 ⇒ 判残",
         tidy.lock_is_stale({"pid": 999999}, tidy.LOCK_HEARTBEAT_MS * 3 + 1000) is True),
        ("刚续期且持有进程存活 ⇒ 不算残",
         tidy.lock_is_stale({"pid": os.getpid()}, tidy.LOCK_HEARTBEAT_MS * 3 + 1000) is False),
    ]:
        if not cond:
            fails.append("lock_is_stale: " + label)
        print("  %s  %s" % ("OK  " if cond else "FAIL", label))

# 7.5 hold_evidence：只在「有残锁点名」时判残留 —— 被让路但真在干活（心跳/发布锁）的不许点名。
import json          # noqa: E402
import tempfile      # noqa: E402
import time          # noqa: E402
_fx = tempfile.mkdtemp(prefix="tidy-hold-evidence-")     # 一次性夹具，落在系统临时目录（不删，见下）
_prof, _locks = os.path.join(_fx, "profiles"), os.path.join(_fx, "locks")
os.makedirs(os.path.join(_prof, "示例企业A", "toutiao"))
os.makedirs(os.path.join(_prof, "示例企业B", "csdn"))
os.makedirs(_locks)
open(os.path.join(_prof, "示例企业B", "csdn", ".publishing"), "w", encoding="utf-8").close()
_lk = os.path.join(_locks, "示例企业A__toutiao.lock")
with open(_lk, "w", encoding="utf-8") as f:
    f.write(json.dumps({"pid": 999999, "ent": "示例企业A", "platform": "toutiao"}, ensure_ascii=False))
_now = time.time()
os.utime(_lk, (_now - 3600, _now - 3600))                # 1 小时未续期
_live, _dead = tidy.hold_evidence({"示例企业A/toutiao": 103.9, "示例企业B/csdn": 20.0},
                                  profiles=_prof, lockdir=_locks)
for label, cond in [
    ("有新鲜 .publishing 心跳的 ⇒ 归入「真在干活」，不点名", "示例企业B/csdn" in _live),
    ("残锁点名 + profile 仍被占 ⇒ 点名残留实例", "示例企业A/toutiao" in _dead),
    ("点名的体量随平台带上（103.9 MB）", abs(_dead.get("示例企业A/toutiao", (None, 0))[1] - 103.9) < 0.05),
    ("（**没接启动时刻**时）被让路但没有残锁点名 ⇒ 不报——0928 起第二路见第 12 节",
     tidy.hold_evidence({"X/y": 1.0}, profiles=_prof, lockdir=_locks)[1] == {}),
]:
    if not cond:
        fails.append("hold_evidence: " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))
print("  （夹具留在 %s，不删：本环境删除会走回收站且受批量守卫限制，见 AGENTS.md）" % _fx)

# ================= 8. 四段静默失效探测（F5，0920 新增）=================
# 背景：此前只有 A/A2 有探测器，B / C / 脚本归档 / 7 天保留 判据哑了报告同样只显示「0 个」，
# 与「真的没有」无法区分（0920 实测 _archive 880 个够龄条目 100% 被引用保护挡住，报告只写
# 「引用保护 880 个」）。这一节钉住两层判据 + 「没跑 ≠ 没候选」这条最容易踩的区分。
print("\n=== 8. 四段静默失效探测（F5）===")


def _seg_rec(cand=0, did=0, gated=0, ran=True, examined=0):
    return {"ran": ran, "cand": cand, "did": did, "gated": gated, "examined": examined}


def _day(date, segs):
    return {"date": date, "segs": segs}


def _kinds(findings):
    return {x["key"]: x["kind"] for x in findings}


# 8.1 同晚硬证据「有候选却一个没动」——用 0920 那轮的真实数字
_real = {
    "b":       _seg_rec(0, 0),
    "c":       _seg_rec(239, 239),
    "scripts": _seg_rec(117, 114, gated=3),
    "archive": _seg_rec(880, 0, gated=880),
    "temp":    _seg_rec(143, 130, gated=13),
}
_k = _kinds(tidy.seg_idle_findings([], "2026-09-20", _real))
for label, cond in [
    ("_archive：880 个够龄候选全被引用保护挡住 ⇒ 点名 blocked", _k.get("archive") == "blocked"),
    ("C 段 239 个全清掉 ⇒ 不报（真的干了活）", "c" not in _k),
    ("脚本归档：只被挡 3 个（< SEG_BLOCK_MIN_CAND）⇒ 不报，免得吵", "scripts" not in _k),
    ("7 天保留·临时文件：清了 130 个 ⇒ 不报", "temp" not in _k),
]:
    if not cond:
        fails.append("8.1 " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

# 8.2 阈值边界 + 「首次出现才 ⚠」的形态计数。
#     `_archive` 那种「够龄条目全是文档点名的回滚路径」是**稳定**状态：晚晚打 ⚠ 会变成
#     谁都懒得看的告警洪水，所以 nights=1（形态刚出现）才 ⚠，持续时降级成一行 ℹ。
_t = tidy.SEG_BLOCK_MIN_CAND
_blk_hist = [_day("2026-09-%02d" % d, {"archive": _seg_rec(900, 0, gated=880)}) for d in (18, 19)]
for label, cond in [
    (f"被挡 {_t - 1} 个（差一个）⇒ 不报",
     "archive" not in _kinds(tidy.seg_idle_findings([], "2026-09-20", {"archive": _seg_rec(_t - 1, 0, gated=_t - 1)}))),
    (f"被挡 {_t} 个 ⇒ 报",
     "archive" in _kinds(tidy.seg_idle_findings([], "2026-09-20", {"archive": _seg_rec(_t, 0, gated=_t)}))),
    ("形态首次出现（前一晚没被挡）⇒ nights=1（这一晚打 ⚠）",
     [x.get("nights") for x in tidy.seg_idle_findings([], "2026-09-20",
                                                      {"archive": _seg_rec(900, 0, gated=880)})] == [1]),
    ("前两晚同样被挡 ⇒ nights=3（降级成 ℹ，不重复告警）",
     [x.get("nights") for x in tidy.seg_idle_findings(_blk_hist, "2026-09-20",
                                                      {"archive": _seg_rec(900, 0, gated=880)})] == [3]),
    ("前一晚清了东西 ⇒ 形态断过，nights 重新从 1 计",
     [x.get("nights") for x in tidy.seg_idle_findings(
         [_day("2026-09-19", {"archive": _seg_rec(900, 10, gated=880)})], "2026-09-20",
         {"archive": _seg_rec(900, 0, gated=880)})] == [1]),
]:
    if not cond:
        fails.append("8.2 " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

# 8.3 「本轮没跑」≠「跑了但没候选」：`--only-a` 轮次与未启用的段一律不判。
#     若不区分，每次重试（或 --purge-days 0 / --archive-scripts-days 0）都会攒出假告警
#     —— 就是 0920 修的 a_skip_streak / held_streaks 那类错的翻版。
for label, cond in [
    ("`--only-a` 轮（segs 为空）不判任何段", tidy.seg_idle_findings([], "2026-09-20", {}) == []),
    ("段标记 ran=False（本轮没启用/没跑）⇒ 不判",
     tidy.seg_idle_findings([], "2026-09-20",
                            {"archive": _seg_rec(0, 0, ran=False)}) == []),
]:
    if not cond:
        fails.append("8.3 " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

# 8.4 跨晚连续性「连续 N 晚既没候选也没干活」——输入由日常产出，连着这么多晚空不正常
_idle_today = {"b": _seg_rec(0, 0)}
_h5 = [_day("2026-09-%02d" % d, {"b": _seg_rec(0, 0)}) for d in range(15, 20)]   # 09-15~09-19 共 5 晚
_h6 = [_day("2026-09-%02d" % d, {"b": _seg_rec(0, 0)}) for d in range(14, 20)]   # 09-14~09-19 共 6 晚
_h6_cand = [_day("2026-09-%02d" % d, {"b": _seg_rec(5 if d == 16 else 0, 0)}) for d in range(14, 20)]
_h6_gap = [_day("2026-09-%02d" % d, {"b": _seg_rec(0, 0)}) for d in range(14, 20) if d != 17]
for label, cond in [
    (f"今天 + 前 5 晚（共 6 晚）⇒ 不够 {tidy.SEG_IDLE_WARN_NIGHTS} 晚，不报",
     _kinds(tidy.seg_idle_findings(_h5, "2026-09-20", _idle_today)) == {}),
    (f"今天 + 前 6 晚（共 {tidy.SEG_IDLE_WARN_NIGHTS} 晚）⇒ 报 idle，且晚数如实 7",
     [x.get("nights") for x in tidy.seg_idle_findings(_h6, "2026-09-20", _idle_today)] == [7]),
    ("回放中某晚有候选（cand>0）⇒ 链断在那里，不报",
     _kinds(tidy.seg_idle_findings(_h6_cand, "2026-09-20", _idle_today)) == {}),
    ("某晚台账里没有该段的轮次（如那天只跑了 --only-a）⇒ 无法证明连续，不报",
     _kinds(tidy.seg_idle_findings(_h6_gap, "2026-09-20", _idle_today)) == {}),
]:
    if not cond:
        fails.append("8.4 " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

# 8.5 同日多轮：按「该日最后一轮**跑过该段的**」取值 —— 末尾那轮是 --only-a（无 segs）时，
#     不能把整天判成「没跑过」，也不能把它的 0 当成新的一天。
_h6_twice = [dict(r) for r in _h6]
_h6_twice.append({"date": "2026-09-17"})          # 同日再补一轮 --only-a（无 segs 字段）
_h6_twice.sort(key=lambda r: r["date"])
for label, cond in [
    ("同日末尾的 --only-a 轮不覆盖该日已跑过的数据 ⇒ 仍能连成 7 晚",
     [x.get("nights") for x in tidy.seg_idle_findings(_h6_twice, "2026-09-20", _idle_today)] == [7]),
    ("seg_rows_by_day 只认 ran=True 的轮次",
     set(tidy.seg_rows_by_day([{"date": "2026-09-19", "segs": {"b": _seg_rec(0, 0, ran=False)}},
                               {"date": "2026-09-19", "segs": {"b": _seg_rec(0, 0)}}], "b")) == {"2026-09-19"}),
    ("旧版台账（没有 segs 字段）⇒ 无从判断，返回空",
     tidy.seg_rows_by_day([{"date": "2026-09-19", "a_ran": False}], "b") == {}),
]:
    if not cond:
        fails.append("8.5 " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

# 8.6 接线：main 必须把**各段**（名单正本＝`SEG_DEFS`）实得记进台账、并用同一处判据
_cond = ("segs_today = {" in _tidy_src and '"segs": segs_today,' in _tidy_src
         and "seg_idle_findings(read_history(), today, segs_today)" in _tidy_src)
if not _cond:
    fails.append("main 没有把各段实得接进台账/判据")
print("  %s  main 把各段实得写进台账，且判据只有一处实现" % ("OK  " if _cond else "FAIL"))

print("=== 9. 扫描面探测器（F5 ③）：归零 / 骤降当晚就报 ===")
# 9.1 形态判定：基线＝窗口内最多的一晚；「归零」「骤降到 1/5 以下」才报。
#     为什么必须有这一层：`cand` 归零是「判据坏了」与「今晚真没有」**共有**的表现，
#     前两层要攒够 20 个候选或 7 晚才响 —— 判据改窄的第一晚，报告上什么都看不出来。
_h_surf = [_day("2026-09-%02d" % d, {"b": _seg_rec(0, 0, examined=800)}) for d in (18, 19)]


def _surf_kind(examined, history=None, key="b", cand=0, did=0):
    segs = {key: _seg_rec(cand, did, examined=examined)}
    return _kinds(tidy.seg_idle_findings(history if history is not None else _h_surf,
                                         "2026-09-20", segs)).get(key)


def _surf_nights(examined, history, key="b"):
    segs = {key: _seg_rec(0, 0, examined=examined)}
    return [x.get("nights") for x in tidy.seg_idle_findings(history, "2026-09-20", segs)]


for label, cond in [
    ("扫描面归零（基线 800 → 本轮 0）⇒ surface/zero",
     _surf_kind(0) == "surface"),
    ("骤降到基线的 12.5%（800 → 100）⇒ surface/drop",
     [x["mode"] for x in tidy.seg_idle_findings(_h_surf, "2026-09-20",
                                                {"b": _seg_rec(0, 0, examined=100)})
      if x["kind"] == "surface"] == ["drop"]),
    ("只掉到基线的 25%（800 → 200）⇒ 不报（日常波动，别吵）",
     _surf_kind(200) is None),
    (f"基线太小（30 < SEG_SURFACE_MIN_BASE={tidy.SEG_SURFACE_MIN_BASE}）⇒ 不判",
     _surf_kind(0, history=[_day("2026-09-19", {"b": _seg_rec(0, 0, examined=30)})]) is None),
    ("一晚可比数据都没有（新装/台账太旧）⇒ 不判",
     _surf_kind(0, history=[]) is None),
    ("基线取窗口内**最多**的一晚，不被已经降下来的那几晚拖低",
     _surf_kind(0, history=[_day("2026-09-%02d" % d, {"b": _seg_rec(0, 0, examined=e)})
                            for d, e in ((17, 20), (18, 800), (19, 30))]) == "surface"),
    ("形态首次出现 ⇒ nights=1（这一晚打 ⚠）", _surf_nights(0, _h_surf) == [1]),
    ("前一晚也归零 ⇒ nights=2（降级成一行 ℹ，不重复告警）",
     _surf_nights(0, [_day("2026-09-18", {"b": _seg_rec(0, 0, examined=800)}),
                      _day("2026-09-19", {"b": _seg_rec(0, 0, examined=0)})]) == [2]),
    ("中间隔了一晚正常 ⇒ 链条断，nights 重新从 1 计",
     _surf_nights(0, [_day("2026-09-18", {"b": _seg_rec(0, 0, examined=0)}),
                      _day("2026-09-19", {"b": _seg_rec(0, 0, examined=800)})]) == [1]),
    ("老台账没有 examined 字段 ⇒ 取 0 且基线 <50 ⇒ 不判（不会被误读成归零）",
     tidy.seg_idle_findings(
         [{"date": "2026-09-19", "segs": {"b": {"ran": True, "cand": 5, "did": 5}}}],
         "2026-09-20", {"b": {"ran": True, "cand": 0, "did": 0}}) == []),
    ("本轮没跑该段（ran=False）⇒ 不看 examined",
     tidy.seg_idle_findings(_h_surf, "2026-09-20",
                            {"b": _seg_rec(0, 0, ran=False, examined=0)}) == []),
    ("② 已报的段不再重复报 ③（同一件事只念一遍，免得两段 ⚠ 讲同一晚）",
     _kinds(tidy.seg_idle_findings(
         [_day("2026-09-%02d" % d, {"b": _seg_rec(0, 0, examined=800)}) for d in range(13, 20)],
         "2026-09-20", {"b": _seg_rec(0, 0, examined=0)})) == {"b": "idle"}),
    ("③ 独立于 ②：历来有活干、只是扫描面今晚塌了 ⇒ 只有 surface（当晚就响）",
     _kinds(tidy.seg_idle_findings(
         [_day("2026-09-%02d" % d, {"b": _seg_rec(5, 5, examined=800)}) for d in range(14, 20)],
         "2026-09-20", {"b": _seg_rec(0, 0, examined=0)})) == {"b": "surface"}),
]:
    if not cond:
        fails.append("9.1 " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

# 9.2 真实场景不误报 + 关键不变量：`examined` 必须在**任何删除之前**计数，
#     否则「今晚把它清干净了」会让自己当晚变成「扫描面归零」，凭空生出一条告警。
#     可判定的写法：examined ≥ cand（两者之差正好是「不够龄」那一层），且 dry-run 与
#     真跑的 examined 相同 —— 后者由「计数点在 if apply 之外」保证。
_inv = []
_dry = {}
tidy.clean_regen_dirs(False, 0, stats=_dry.setdefault("b", {}))
tidy.clean_loose_temp(False, 0, stats=_dry.setdefault("c", {}))
tidy.purge_archive(False, tidy.PURGE_DAYS, stats=_dry.setdefault("archive", {}))
tidy.purge_temp_deep(False, tidy.PURGE_DAYS, stats=_dry.setdefault("temp", {}))
tidy.archive_script_candidates(tidy.PURGE_DAYS, stats=_dry.setdefault("scripts", {}))
# 1013 新增的 D 段（交付包）也归这台探测器管：它会打报文，收进缓冲区别混进逐条判定
with contextlib.redirect_stdout(io.StringIO()):
    tidy.clean_stale_packages(False, tidy.PACKAGE_KEEP_DAYS,
                              stats=_dry.setdefault("pkg", {}))
_real_cand = {k: 0 for k in _dry}   # 本断言只查下界关系
for k, st in _dry.items():
    e = st.get("examined")
    _inv.append((k, e))
    if e is None:
        fails.append(f"9.2 {k} 段没有写 examined（扫描面探测器会永远瞎）")
        print(f"  FAIL  {k} 段的扫描函数未写 stats['examined']")
    else:
        print(f"  OK    {k} 段扫描面实测 examined={e}（≥cand 恒成立：差值就是「不够龄」那层）")

for label, cond in [
    ("每一段的 examined 都非负整数（段数＝`len(SEG_DEFS)` 现算，别手抄）",
     len(_inv) == len(tidy.SEG_DEFS) and all(isinstance(e, int) and e >= 0 for _k, e in _inv)),
    ("计数点在删除之前（源码级：统计先于 `if apply:` 的删除分支）",
     _tidy_src.count('stats["examined"] = seen') >= 5),
    ("main 把 examined 逐段传给台账（处数＝`len(SEG_DEFS)` 现算；写死「五处」的写法就是加一段红一次的那种）",
     _tidy_src.count('"examined": seg_st[') == len(tidy.SEG_DEFS)),
    ("main 建了逐段出参字典并传给各扫描函数",
     "seg_st = {k: {} for k, _label in SEG_DEFS}" in _tidy_src
     and "stats=seg_st[\"archive\"]" in _tidy_src and "stats=seg_st[\"temp\"]" in _tidy_src
     and "stats=seg_st[\"scripts\"]" in _tidy_src),
    ("三个常量齐备（窗口/最小基线/骤降比例）",
     (tidy.SEG_SURFACE_BASE_NIGHTS, tidy.SEG_SURFACE_MIN_BASE, tidy.SEG_SURFACE_DROP_RATIO)
     == (7, 50, 0.2)),
]:
    if not cond:
        fails.append("9.2 " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))

print("\n=== 10. 长跑实例默认让路、显式 --clean-longrun 才清（1208 用户改判）===")
# 为什么要有这一节：让路判据原来是「有进程占着就让路」，不看占多久 —— 实测有个实例挂了
# 30 小时（idleCloseMin=30 没回收它），A 段连着 4 晚整段让路、一个目录没清。
# 1208 用户改判：>3 小时的长跑实例**默认也只报黄、不动缓存**；要清必须显式 --clean-longrun
# （＝这里传 hold_longrun=False）。阈值边界仍用「显式放行」那一档验，默认那一档另断言。
_dir_under = str(tidy.PROFILES / "示例企业A" / "toutiao")
_expect_key = os.path.normcase(os.path.normpath(_dir_under))   # 0928：只认这一个目录，见下
_real_dirs, _real_started = tidy.chrome_user_data_dirs, tidy.chrome_instance_started
try:
    for _label, _age_min, _should_skip in [("刚起的实例（5 分钟）", 5, True),
                                           ("长跑实例（30 小时 = 1800 分钟）", 1800, False),
                                           ("刚好卡在阈值内（179 分钟）", 179, True),
                                           ("刚好过阈值（181 分钟）", 181, False)]:
        tidy.chrome_user_data_dirs = lambda _d=_dir_under: [_d]
        tidy.chrome_instance_started = lambda _a=_age_min: {
            os.path.normcase(os.path.normpath(_dir_under)): dt.datetime.now() - dt.timedelta(minutes=_a)}
        _reasons, _notes, _prefixes, _skip_all, _longrun10 = tidy.busy_info(hold_longrun=False)
        # 0928 改判法：原来写的是 `bool(_prefixes)`（「有没有任何让路」）。真机上如果此刻**别
        # 的平台正在发布**（发布锁/心跳照样往 prefixes 里加），这一节就会假红 —— 0928 实测撞上
        # 示例企业D toutiao 正在发 ⇒ 长跑那例被判成「实际让路」。改成只认**本例那一个目录**在不在，
        # 既不被别人污染，也不会像下一例那样「别人的锁替我判绿」（那种是假绿，更危险）。
        _skipped = any(os.path.normcase(os.path.normpath(p)) == _expect_key for p in _prefixes)
        _ok = (_skipped == _should_skip)
        if not _ok:
            fails.append("10 %s：期望%s，实际%s" % (_label, "让路" if _should_skip else "不让路",
                                                "让路" if _skipped else "不再让路（照清）"))
        print("  %s  %s ⇒ %s" % ("OK  " if _ok else "FAIL", _label,
                               "让路" if _skipped else "不再让路（照清）"))
    # 1208：默认档下 >3 小时也必须让路（只报黄、不动缓存）
    tidy.chrome_user_data_dirs = lambda: [_dir_under]
    tidy.chrome_instance_started = lambda: {
        os.path.normcase(os.path.normpath(_dir_under)): dt.datetime.now() - dt.timedelta(minutes=1800)}
    _r, _n, _p, _sa, _lr10c = tidy.busy_info()
    _ok = any(os.path.normcase(os.path.normpath(x)) == _expect_key for x in _p)
    if not _ok:
        fails.append("10 1208 默认档：1800 分钟长跑实例也必须让路（只报黄、不动缓存）")
    print("  %s  1208 默认档：1800 分钟长跑实例 ⇒ 让路（只报黄）" % ("OK  " if _ok else "FAIL"))
    # 探测不到启动时刻时必须退回「让路」（保守方向不能丢）——同样只认本例这个目录
    tidy.chrome_instance_started = lambda: {}
    _r, _n, _p, _sa, _lr10b = tidy.busy_info(hold_longrun=False)
    _ok = any(os.path.normcase(os.path.normpath(x)) == _expect_key for x in _p)
    if not _ok:
        fails.append("10 取不到启动时刻时应退回让路（保守方向）")
    print("  %s  取不到启动时刻 ⇒ 退回让路（保底）" % ("OK  " if _ok else "FAIL"))
    # 阈值本身
    _ok = tidy.HOLD_YIELD_MAX_MIN == 180
    if not _ok:
        fails.append("10 HOLD_YIELD_MAX_MIN 不是 180 分钟")
    print("  %s  阈值 HOLD_YIELD_MAX_MIN = %d 分钟" % ("OK  " if _ok else "FAIL", tidy.HOLD_YIELD_MAX_MIN))
finally:
    tidy.chrome_user_data_dirs, tidy.chrome_instance_started = _real_dirs, _real_started

print("\n=== 11. 长跑安全阀的**输入探针**：chrome 启动时刻解析（0928 补）===")
# 为什么单列一节：第 10 节用 `tidy.chrome_instance_started = lambda: {...}` **打桩喂合成字典**，
# 真调 PowerShell 那段解析从来没被跑过。结果解析坏了（PS 裸 `.ToString()` 出中文区域格式
# `2026/9/24 18:34:24`，代码按 `%Y%m%d%H%M%S` 解 ⇒ 每行 ValueError 被 `except` 逐行静默吞 ⇒
# 字典恒空 ⇒ 「>3 小时不再让路」连坏四晚、报告里一个字没有），测试依然全绿。
# 这一节把探针本身钉住：①合成语料证明它**能红**（旧格式必须被记成 swallowed），②真调一次证明
# 管线没断，③源码断言防有人把格式串改回裸 `.ToString()`。
_udd11 = os.path.normpath(str(tidy.PROFILES / "示例企业D" / "shunqi"))
_tok = '--user-data-dir="%s" --remote-debugging-port=9549' % _udd11


def _chk11(label, cond):
    if not cond:
        fails.append("11 " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))


# ①-1 固定格式（现行 PS 输出）：必须解析成功
_m11, _s11 = tidy.parse_chrome_started_lines("20260924183424\t" + _tok)
_chk11("固定格式 `yyyyMMddHHmmss` ⇒ 解析 1 条、吞 0 条",
       len(_m11) == 1 and _s11["parsed"] == 1 and _s11["swallowed"] == 0
       and os.path.normcase(_udd11) in _m11)
# ①-2 **旧的真实坏形**：中文区域格式 ⇒ 必须算成 swallowed（这条就是「探针能红」的证明）
_m11b, _s11b = tidy.parse_chrome_started_lines("2026/9/24 18:34:24\t" + _tok)
_chk11("中文区域格式（0928 之前的坏形）⇒ 记为 swallowed=1、字典空——探针必须能红",
       len(_m11b) == 0 and _s11b["swallowed"] == 1 and _s11b["parsed"] == 0)
# ①-3 混合：无 udd 的行不进 with_udd；同 udd 多进程取**最早**（取最晚会把长跑实例当成刚起）
_mix11 = ("20260928010000\t" + _tok + "\n"
          "20260924183424\t" + _tok + "\n"
          "20260928010000\t--type=gpu-process\n")
_m11c, _s11c = tidy.parse_chrome_started_lines(_mix11)
_chk11("同 udd 多进程取最早 ⇒ 启动时刻=0924 而非 0928；无 udd 行不计 with_udd",
       _s11c["lines"] == 3 and _s11c["with_udd"] == 2 and _s11c["distinct_udd"] == 1
       and _s11c["parsed"] == 2 and _m11c[os.path.normcase(_udd11)].day == 24)
# ①-4 空/None 输入不许抛（PS 不可用时调用方要能退回让路）
_m11d, _s11d = tidy.parse_chrome_started_lines("")
_chk11("空输入 ⇒ 安静返回空字典、不抛异常", _m11d == {} and _s11d["lines"] == 0)
# ② 真调一次 PowerShell + 解析（替掉打桩的那段）
_real11 = tidy.chrome_instance_started()
_st11 = dict(tidy.CHROME_STARTED_STATS)
if _st11.get("lines", 0) == 0:
    print("  ℹ   真调：本机此刻没有任何 chrome 进程 ⇒ 这条只报不判（①-2 已证明坏形能红）")
else:
    _chk11("真调 PowerShell ⇒ 吞掉 0 行（格式再漂就红在这里）；有 profile 路径就必须解析出时刻",
           _st11.get("swallowed", 0) == 0
           and (_st11.get("with_udd", 0) == 0 or len(_real11) >= 1))
    print("       实测 lines=%s with_udd=%s distinct_udd=%s parsed=%s swallowed=%s 字典 %d 项"
          % (_st11.get("lines"), _st11.get("with_udd"), _st11.get("distinct_udd"),
             _st11.get("parsed"), _st11.get("swallowed"), len(_real11)))
# ②b 端到端前提证明：PS 裸 `.ToString()`（0928 之前那行）在本机**确实**出中文区域格式。
#     没有这一条，② 就是空跑——它验的是「按旧写法喂进解析器会当场吞光」。
_old_ps = ('Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | '
           'ForEach-Object { $_.CreationDate.ToString() + "`t" + $_.CommandLine }')
try:
    _raw11 = subprocess.run(["powershell", "-NoProfile", "-Command", _old_ps],
                            capture_output=True, timeout=60).stdout or b""
    _m11e, _s11e = tidy.parse_chrome_started_lines(_raw11.decode("utf-8", errors="replace"))
    if _s11e["with_udd"] == 0:
        print("  ℹ   真调（旧格式对照）：本机没有带 --user-data-dir 的 chrome 进程 ⇒ 这条只报不判")
    else:
        _chk11("旧写法（裸 ToString）实测出的是区域格式 ⇒ 喂进解析器必被判负（swallowed>0）",
               _s11e["swallowed"] > 0 and len(_m11e) == 0)
        print("       实测 with_udd=%s swallowed=%s parsed=%s —— 这就是连坏四晚的那个形状"
              % (_s11e["with_udd"], _s11e["swallowed"], _s11e["parsed"]))
except Exception as _e11:
    fails.append("11 旧格式对照探针跑不起来: %s" % _e11)
    print("  FAIL  旧格式对照探针异常: %s" % _e11)
# ②c 吞行时报告必须**响**：把 stats 摆成坏形喂给 busy_info，notes 里必须出现那行 ⚠。
#     （当年坏就坏在「吞了字不吭」，连坏四晚日志里一个字没有 —— 这条验的是它现在会吭。）
_dirs_keep, _started_keep = tidy.chrome_user_data_dirs, tidy.chrome_instance_started
tidy.chrome_user_data_dirs = lambda: []
tidy.chrome_instance_started = lambda: {}
tidy.CHROME_STARTED_STATS.clear()
tidy.CHROME_STARTED_STATS.update({"lines": 13, "with_udd": 13, "distinct_udd": 13,
                                  "parsed": 0, "swallowed": 13})
_r11, _n11, _p11, _sa11, _lr11 = tidy.busy_info()
_chk11("吞行时 busy_info 必须往报告里打 ⚠（不再静默失效）",
       any("启动时刻解析吞掉" in x for x in _n11))
tidy.chrome_user_data_dirs, tidy.chrome_instance_started = _dirs_keep, _started_keep
tidy.CHROME_STARTED_STATS.clear()
# ③ 源码断言：格式串与「响了没」都不许被改回去
_src11 = (tidy.ROOT / "publish-pipeline" / "scripts" / "tidy_workspace.py").read_text(encoding="utf-8")
_chk11("PS 端必须显式 ToString(\"yyyyMMddHHmmss\")（不许改回裸 .ToString()）",
       'ToString("yyyyMMddHHmmss")' in _src11 and '.ToString() + "`t"' not in _src11)
_chk11("吞行必须在报告里打 ⚠（busy_info 引用 CHROME_STARTED_STATS 的 swallowed）",
       'CHROME_STARTED_STATS.get("swallowed")' in _src11)
tidy.CHROME_STARTED_STATS.clear()

print("\n=== 12. 疑似残留实例的**第二路证据**（0928 用户定：无锁＋心跳过期＋占用 >2 小时）===")
# 0920 的原判据只认「有残锁点名」，而 0927 的真实形态是：一次性修复脚本
# `工具脚本/repair-example_d-0927.js` 留下一个停在顺企网产品表单页的窗口 —— **没有管线锁**
# （只有 Chrome 自带的 0 字节 Profile.lock）、心跳早过期 ⇒ ③类告警一个字不响，只能靠
# ②「连续 ≥3 晚被让路」间接暴露，每晚让路 55.3 MB、连累四晚。
# ⚠ 这一路**仍然只报告**：让路仍由 busy_info 决定，hold_evidence 从不放行清理。
_fx12 = tempfile.mkdtemp(prefix="tidy-residual-")
_p12, _l12 = os.path.join(_fx12, "profiles"), os.path.join(_fx12, "locks")
for _seg in (("示例企业D", "shunqi"), ("示例企业D", "weixin"), ("示例企业A", "baijiahao")):
    os.makedirs(os.path.join(_p12, *_seg))
os.makedirs(_l12)
open(os.path.join(_p12, "示例企业A", "baijiahao", ".publishing"), "w", encoding="utf-8").close()


def _k12(a, b):
    return os.path.normcase(os.path.normpath(os.path.join(_p12, a, b)))


_now12 = dt.datetime.now()
_st12 = {_k12("示例企业D", "shunqi"): _now12 - dt.timedelta(minutes=330),     # ≈5.5 小时（0927 实测值）
         _k12("示例企业D", "weixin"): _now12 - dt.timedelta(minutes=95),      # 未到 2 小时
         _k12("示例企业A", "baijiahao"): _now12 - dt.timedelta(days=2)}       # 有新鲜心跳＝真在干活
_pg12 = {_k12("示例企业D", "shunqi"): ["https://cp.11467.com/home/product/product_add?pro_id=57977415"]}
_held12 = {"示例企业D/shunqi": 10.5, "示例企业D/weixin": 33.1, "示例企业A/baijiahao": 8.0}
_lv12, _dd12 = tidy.hold_evidence(_held12, profiles=_p12, lockdir=_l12,
                                  started_map=_st12, pages=_pg12)
_why12 = _dd12.get("示例企业D/shunqi", ("", 0))[0]


def _chk12(label, cond):
    if not cond:
        fails.append("12 " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))


_chk12("无锁＋心跳过期＋连续占用 5.5 小时 ⇒ 点名（0927 那个形态现在会响）",
       "示例企业D/shunqi" in _dd12)
_chk12("证据里带连续占用时长与那一页的 URL",
       "5.5 小时" in _why12 and "product_add" in _why12)
_chk12("URL 命中后台表单特征 ⇒ 标注「像后台表单/编辑页」（只是标注、不是判据）",
       "像后台表单" in _why12)
_chk12("体量随平台带上（10.5 MB）", abs(_dd12.get("示例企业D/shunqi", (None, 0))[1] - 10.5) < 0.05)
_chk12("占用 95 分钟（未到 RESIDUAL_HOLD_MIN=120）⇒ 不点名（可能是人工在补发）",
       "示例企业D/weixin" not in _dd12)
_chk12("有 15 分钟内新鲜心跳 ⇒ 即便占了两天也不点名、归「真在干活」",
       "示例企业A/baijiahao" not in _dd12 and "示例企业A/baijiahao" in _lv12)
_chk12("started_map=None（调用方没接线）⇒ 第二路整体不判＝与 0928 之前逐字相同（保守方向）",
       tidy.hold_evidence(_held12, profiles=_p12, lockdir=_l12)[1] == {})
_nopg = tidy.hold_evidence({"示例企业D/shunqi": 10.5}, profiles=_p12, lockdir=_l12,
                           started_map=_st12)[1]
_chk12("pages=None ⇒ 照点名、但明写「页面：本轮没查」（取不到信息不许冒充「没问题」）",
       "示例企业D/shunqi" in _nopg and "本轮没查" in _nopg["示例企业D/shunqi"][0])
_noprt = tidy.hold_evidence({"示例企业D/shunqi": 10.5}, profiles=_p12, lockdir=_l12,
                            started_map=_st12, pages={})[1]
_chk12("查了但拿不到该实例 CDP 端口 ⇒ 明写「拿不到该实例的 CDP 端口」",
       "CDP 端口" in _noprt.get("示例企业D/shunqi", ("", 0))[0])
_src12 = (tidy.ROOT / "publish-pipeline" / "scripts" / "tidy_workspace.py").read_text(encoding="utf-8")
_chk12("阈值 RESIDUAL_HOLD_MIN = 120 分钟", tidy.RESIDUAL_HOLD_MIN == 120)
_chk12("main 必须把 started_map 与 pages 接上（漏接＝第二路静默失效）",
       "hold_evidence(held_by, started_map=_started_at, pages=_pages)" in _src12
       and "chrome_instance_pages() if held_by else None" in _src12)
_hb_body = _src12.split("def hold_evidence(", 1)[1].split("\ndef ", 1)[0]
_chk12("hold_evidence 只报告：函数体里不许出现 skip_all / prefixes.append（让路仍归 busy_info）",
       "skip_all" not in _hb_body and "prefixes.append" not in _hb_body)
print("  （夹具留在 %s，不删：本环境删除走回收站且受批量守卫限制，见 AGENTS.md）" % _fx12)

print("\n=== 13. >3h 长跑实例也必须进「疑似残留实例」探测（1009 用户批准，仍只报告）===")
# 来历：`HOLD_YIELD_MAX_MIN`（0920 授权「连续占用 >3 小时不再让路」）生效后，长跑实例既不进
# prefixes（不让路）也**不进 held_by**，而 `hold_evidence()` 遍历的就是 held_by ⇒ 第③类告警对
# 「忘关 10 小时的后台窗口」**按构造不可能响**。1009 实测：示例企业A/shunqi 无头实例占用 627 分钟、
# 停在顺企网后台登录页，⚠ 告警区 0 行，只留「长跑实例不再让路」一行＋6 个目录 WinError 32/5。
# 本节把「不让路」与「不探测」解耦：仍然**只报告、绝不据此放行清理、绝不进台账 a_held_by**。
_fx13 = tempfile.mkdtemp(prefix="tidy-longrun-")
_p13 = os.path.join(_fx13, "profiles")
_l13 = os.path.join(_fx13, "auth-state", "locks")      # 空锁目录＝本轮没有任何发布锁
os.makedirs(os.path.join(_p13, "示例企业A", "shunqi"))
os.makedirs(_l13)
_ud13 = os.path.normcase(os.path.normpath(os.path.join(_p13, "示例企业A", "shunqi")))
_KEY13 = "示例企业A/shunqi"
# 顺企网**登录页**命中不了 BACKEND_FORM_HINTS（那份名单要的是表单/编辑类词，0928 定的），
# 而这条用例要验的是「命中就标注」，所以喂命中名单的那一页（0927 与 1009 的真实形态都是产品表单页）。
_PG13 = {_ud13: ["https://cp.11467.com/home/product/product_add?pro_id=57977415"]}


def _st13(minutes):
    """合成「该实例的启动时刻」＝现在往前推 minutes 分钟（键口径与 chrome_instance_started 一致）。"""
    return {_ud13: dt.datetime.now() - dt.timedelta(minutes=minutes)}


def _chk13(label, cond):
    if not cond:
        fails.append("13 " + label)
    print("  %s  %s" % ("OK  " if cond else "FAIL", label))


def _exec_ns(src):
    """把源码在**独立命名空间**里 exec 一份（变异体用）；__file__ 指真脚本，__name__ 不是 __main__
    ⇒ 不会跑 main()，只拿到一份可随意打桩的函数与常量。"""
    ns = {"__file__": os.path.join(HERE, "tidy_workspace.py"), "__name__": "tidy_busy_gate_variant"}
    exec(compile(src, "tidy_workspace.py（变异体）", "exec"), ns)
    return ns


def _busy_with(env, started, profiles, lockdir, **kw):
    """在 env（真模块的 `vars(tidy)`，或变异体的命名空间 dict）里打桩跑 busy_info()。

    只桩掉四处**输入**：进程启动时刻、profiles 根、PIPELINE（锁目录由它派生）、user-data-dir 名单；
    让路判据与长跑阈值本身仍走生产实现。⚠ PIPELINE 取 lockdir 的上两级 —— busy_info 里锁目录＝
    `PIPELINE/auth-state/locks`，这样用例读到的是上面那个**空**锁目录，不会被真机上别的平台的
    发布锁/心跳污染（0928 的教训：断言必须只认本例那一个目录）。
    """
    real = (env["chrome_instance_started"], env["PROFILES"], env["PIPELINE"],
            env["chrome_user_data_dirs"])
    try:
        env["chrome_instance_started"] = lambda: dict(started)
        env["PROFILES"] = env["Path"](profiles)
        env["PIPELINE"] = env["Path"](lockdir).parents[1]
        env["chrome_user_data_dirs"] = lambda: [_ud13]
        return env["busy_info"](**kw)
    finally:
        (env["chrome_instance_started"], env["PROFILES"], env["PIPELINE"],
         env["chrome_user_data_dirs"]) = real


_src13 = (tidy.ROOT / "publish-pipeline" / "scripts" / "tidy_workspace.py").read_text(encoding="utf-8")

# 13.1 长跑那例：1208 起默认也让路（只报黄、不动缓存）——但仍必须**被探测到**
_r13, _n13, _pref13, _skip13, _long13 = _busy_with(vars(tidy), _st13(200), _p13, _l13)
_chk13("200 分钟实例默认进 prefixes（1208 起长跑默认不让清缓存）",
       any("shunqi" in os.path.normcase(str(x)) for x in _pref13))
_r13c, _n13c, _pref13c, _skip13c, _long13c = _busy_with(
    vars(tidy), _st13(200), _p13, _l13, hold_longrun=False)
_chk13("hold_longrun=False（--clean-longrun）时不进 prefixes，但 longrun 仍被探测到",
       all("shunqi" not in os.path.normcase(str(x)) for x in _pref13c) and set(_long13c) == {_KEY13})
_chk13("200 分钟实例进 longrun，键＝企业/平台（与 held_by 同口径，main 才接得上）",
       set(_long13) == {_KEY13})
_chk13("longrun 值＝(标签, 连续占用分钟)，分钟数确实 >HOLD_YIELD_MAX_MIN(180)",
       _long13.get(_KEY13, ("", 0.0))[1] > tidy.HOLD_YIELD_MAX_MIN
       and "shunqi" in _long13.get(_KEY13, ("", 0.0))[0])
_chk13("默认那轮说明写「长跑实例默认让路」并指向 --clean-longrun；显式那轮写「长跑实例照清」",
       any("长跑实例默认让路" in x and "--clean-longrun" in x for x in _n13)
       and any("长跑实例照清" in x for x in _n13c))

# 13.2 阈值两侧与探测退路：让路判据一字未动
_r2, _n2, _pref2, _sk2, _long2 = _busy_with(vars(tidy), _st13(100), _p13, _l13)
_chk13("100 分钟实例照常进 prefixes（照常让路），且不进 longrun",
       any("shunqi" in os.path.normcase(str(x)) for x in _pref2) and _long2 == {})
_chk13("取不到启动时刻（探测退路）＝longrun 空、仍保守让路",
       _busy_with(vars(tidy), {}, _p13, _l13)[4] == {})

# 13.3 长跑键喂给 hold_evidence：复用第二路证据，不另起口径
_lv13, _dd13 = tidy.hold_evidence({_KEY13: 12.3}, profiles=_p13, lockdir=_l13,
                                  started_map=_st13(200), pages=_PG13)
_chk13("无锁＋无心跳＋连续占用 200 分钟 ⇒ hold_evidence 判它 dead（第二路证据复用）",
       _KEY13 in _dd13)
_chk13("pages 命中后台表单特征词就在证据里标注「像后台表单/编辑页」（只标注、不是判据）",
       "后台表单" in str(_dd13.get(_KEY13, ("", 0.0))[0]))
_chk13("体量随长跑键一起喂进去（12.3 MB，只为报告好看）",
       abs(_dd13.get(_KEY13, (None, 0.0))[1] - 12.3) < 0.05)

# 13.4 main 的接线（漏一处就是「报告里看不见」的静默失效）
_chk13("main 解包 5 个值并把长跑默认/显式开关接上（漏改调用点会红在这里）",
       "reasons, notes, skip_prefixes, skip_all, _longrun = busy_info(" in _src13
       and "hold_longrun=not (args.clean_longrun or args.force)" in _src13
       and '"--clean-longrun"' in _src13)
# 「longrun 不直接混进 held_by」这条 1009 review 抓出过**空跑**：带引号的 `"a_held_by"` 在
# tidy_workspace.py 里出现两次（现算 `grep -F -c '"a_held_by"' publish-pipeline/scripts/tidy_workspace.py`），
# 第一次是 held_streaks() **读**台账那行（`by = last_per_day[d].get("a_held_by")`），在它后面 400 字符里
# 找 `_longrun` 永远找不到 ⇒ 真把长跑键直接并进 `held_by` 也照样绿。现在按**写台账那一行**＋**区间**取证：
# ①字面量 `"a_held_by":`（带冒号）全文件唯一（现算 `grep -F -c '"a_held_by":' …`＝1，只出现在
#   `append_history({` 的台账构造里），锚在它上面才真的落在写台账那一行；②区间探针——从 `held_by`
#   的构造行到写台账那行，把「往 held_by 里写」的行全拎出来：这样的行**只许有构造块那一处**，且
#   都不许提 `_longrun`（1208 起长跑随 `prefixes` 间接进台账属预期，但「直接并键」的写法无论落在
#   构造处、`_longrun_mb` 体量处，还是借个中间变量，都会多出一处写入 ⇒ 红）；③自检区间确实拎得到
#   构造块那一行（拎不到＝标记漂了，②会空跑）。
_HBW13 = ("held_by[", "held_by = ", "held_by.update", "held_by.setdefault", "held_by |= ")
_LG13 = _src13.split('"a_held_by":', 1)[1] if '"a_held_by":' in _src13 else ""
_LG13LINE = _LG13.splitlines()[0] if _LG13 else ""
_preLG13 = _src13.split('"a_held_by":', 1)[0]
_RG13 = (_preLG13.split("held_by = dict(a_held_by)", 1)[1]
         if "held_by = dict(a_held_by)" in _preLG13 else "")
_WR13 = [ln for ln in _RG13.splitlines() if any(f in ln for f in _HBW13)]
_chk13("写台账那一行只取 held_by.items()，且带冒号的 a_held_by 字面量之后 400 字符内不出现 _longrun（锚点唯一）",
       _src13.count('"a_held_by":') == 1 and "held_by.items()" in _LG13LINE
       and "_longrun" not in _LG13[:400])
_chk13("自检：held_by 构造行 → 写台账行之间拎得到构造块那行「往 held_by 里写」（拎不到＝标记漂了，后两条会空跑）",
       any("held_by.get" in ln for ln in _WR13))
_chk13("该区间往 held_by 里写的行只有构造块那一处（多一处＝有人并进了别的键源，长跑键就长在这种地方）",
       len(_WR13) == 1)
_chk13("这些「往 held_by 里写」的行都不直接提 _longrun（1208 起随 prefixes 间接进属预期；直接并键⇒必红）",
       all("_longrun" not in ln for ln in _WR13))
# 13.4b 1009 review I1 收口：长跑那行**必须落在同一个「⚠ 告警：」块里**。
#   原先它是裸的一行（`print(f"   ⚠ 疑似残留实例（长跑未让路）：…")`），而 00:00 任务的转写合同
#   只搬「日志里出现的每一行 `⚠ 告警：` 与 `ℹ` 行」⇒ 报告可以把这行整条不转述、依然算合规
#   （＝探测写了给人看、却没人念）。行清单的正本＝`residual_instance_warning_lines()`：
#   契约＝**这个块只要有行，第一行必须以「⚠ 告警：」开头**；长跑那行的前缀短语
#   「疑似残留实例（长跑未让路）」与「只报告，不代关」原样保留。
#   下面四条是**行为断言**（真调函数拿行清单），不是只看源码文本；能红的变体证明在 13.6。
_HDR13 = ("\n⚠ 告警：以下 (企业, 平台) 有进程占着 profile，却拿不出「真在发布」的证据"
          "（残锁点名，或**无锁＋心跳过期＋连续占用 >%d 小时**），疑似残留实例："
          % (tidy.RESIDUAL_HOLD_MIN // 60))
_TAIL13 = ("    只报告、不擅自清理（进程真占着 user-data-dir，清缓存会打断它）"
           "—— 请人工关掉该残留窗口/实例。")
_LR13 = {"示例企业A/shunqi": ("无未过期发布锁、无 15 分钟内心跳，进程已连续占用 10.5 小时（>120 分钟）",
                             55.3, 627.0)}
_chk13("长跑那一行必须明写「只报告」，不许被改成放行清理",
       "疑似残留实例（长跑未让路）" in _src13 and "只报告" in _src13)
_chk13("长跑那一路也接上 started_map/pages（漏接＝第二路静默失效，0928 同类错）",
       "hold_evidence(_longrun_mb, started_map=_started_at, pages=_pages)" in _src13)
_chk13("③类块的**原有形态**一字未变（dead 单例＝表头／数据行／收尾行三行，其余六类告警不受影响）",
       tidy.residual_instance_warning_lines({"A/b": ("残锁点名", 1.5)}, {})
       == [_HDR13, "    A/b：1.5 MB 未清；残锁点名", _TAIL13])
_chk13("只有长跑行时块照样先打「⚠ 告警：」表头（I1 的靶子：裸行＝报告可合规地不念它）",
       (lambda ls: bool(ls) and ls[0] == _HDR13 and ls[-1] == _TAIL13
        and any("疑似残留实例（长跑未让路）" in x and "只报告，不代关" in x and "627 分钟" in x
                for x in ls))(tidy.residual_instance_warning_lines({}, _LR13)))
_chk13("同一键已被常规那路点过名就不重复念（同一件事只念一遍）",
       len(tidy.residual_instance_warning_lines({"示例企业A/shunqi": ("残锁点名", 1.0)}, _LR13)) == 3)
_chk13("两批都空＝这个块一个字都不打（折过以后仍不是每晚复读）",
       tidy.residual_instance_warning_lines({}, {}) == [])
_chk13("main 经由这个函数出块，且不再另打裸行（源码接线）",
       "residual_instance_warning_lines(_dead, _lr_rows)" in _src13
       and 'print(f"   ⚠ 疑似残留实例' not in _src13)

# 13.5 变异体证明（feedback-verify-probe-before-trusting）：删掉记录 longrun 那一行，本节必须能红。
#      先跑**未变异**的同一套 exec＋打桩当对照：对照跑不出 longrun 就说明夹具本身是空的，
#      那时「变体判负」那条会绿得毫无意义 —— 两条必须一起看。
_MUTATE13 = "longrun[key] = (label, age_min)"
_ctl13, _okv13, _var13 = None, False, None
try:
    _ctl13 = _busy_with(_exec_ns(_src13), _st13(200), _p13, _l13)[4]
except Exception as _e13c:
    print("  ℹ   对照体 exec 异常：%r" % (_e13c,))
if _src13.count(_MUTATE13) == 1:
    try:
        _okv13, _var13 = True, _busy_with(_exec_ns(_src13.replace(_MUTATE13, "pass")),
                                          _st13(200), _p13, _l13)[4]
    except Exception as _e13v:
        _okv13, _var13 = False, None
        print("  ℹ   变异体 exec 异常：%r" % (_e13v,))
else:
    print("  ℹ   变异锚点 %r 在源码里出现 %d 次（不是唯一一处 ⇒ 下面两条都该红）"
          % (_MUTATE13, _src13.count(_MUTATE13)))
_chk13("夹具自检：未变异源码经同一套 exec＋打桩确实产出 longrun（否则变体那条是空跑）",
       _ctl13 is not None and set(_ctl13) == {_KEY13})
_chk13("变体：把记录 longrun 的那行换成 pass ⇒ 13.1「进 longrun」必须判负（探针能红）",
       _okv13 and _var13 is not None and set(_var13) != {_KEY13})

# 13.6 I1 的变体证明（本仓规矩：先证明探针能红，再下结论）：把块守卫换成「只认 dead」
#      ＝「长跑行不配表头」的那次事故形态，长跑单例就必须**拿不到表头行**。
_I1TOK13 = "if not dead and not longrun_rows:"
_ns13i1 = None
if _src13.count(_I1TOK13) == 1:
    try:
        _ns13i1 = _exec_ns(_src13.replace(_I1TOK13, "if not dead:", 1))
    except Exception as _e13i1:
        print("  ℹ   I1 变异体 exec 异常：%r" % (_e13i1,))
else:
    print("  ℹ   I1 变异锚点 %r 在源码里出现 %d 次（不是唯一一处 ⇒ 下面该红）"
          % (_I1TOK13, _src13.count(_I1TOK13)))
_chk13("变体证明：块守卫改成只认 dead ⇒ 长跑单例不再出「⚠ 告警：」块（生产形态必须出块）",
       _ns13i1 is not None
       and _ns13i1["residual_instance_warning_lines"]({}, _LR13) == []
       and tidy.residual_instance_warning_lines({}, _LR13) != [])
print("  （夹具留在 %s，不删：本环境删除走回收站且受批量守卫限制，见 AGENTS.md）" % _fx13)

print("")
if fails:
    print("❌ 未通过:")
    for f in fails:
        print("  - " + f)
    sys.exit(1)
print("✅ 全部通过")
