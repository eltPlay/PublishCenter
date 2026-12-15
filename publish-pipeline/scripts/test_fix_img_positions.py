# -*- coding: utf-8 -*-
"""fix_img_positions 占位符门禁自测（0916 新增，呼应「规则必须可机器校验」元规则）

覆盖 0916 实测事故：某篇被多插出一个 <!--IMG2-->，重复 ID 会让同一张图插两次；
而旧实现用 zip(phs, TARGETS)，占位符多于 3 个时**多的那个被静默丢掉**（图上少一张、无任何报错）。

用法：python publish-pipeline/scripts/test_fix_img_positions.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fix_img_positions as F  # noqa: E402

PASS, FAIL = [], []


def chk(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(f"  {'✅' if cond else '❌'} {name}" + (f"  [{detail}]" if detail and not cond else ""))


def mkdoc(fracs, ids):
    """真实形态文档：H1 + 100 段（段间空行），占位按给定百分比插在段间"""
    body = []
    for i in range(100):
        body += [f"第 {i} 段内容行。", ""]
    n = len(body)
    slots = sorted((int(n * f), ph) for f, ph in zip(fracs, ids))
    out, cur = [], 0
    for pos, ph in slots:
        out += body[cur:pos] + [f"<!--IMG{ph}-->", ""]
        cur = pos
    out += body[cur:]
    return ["# 示例标题", ""] + out


print("fix_img_positions 占位符门禁自测")

print("\n[1] 合格稿（3 个占位、25/50/75、ID 0/1/2）")
d = mkdoc([0.25, 0.50, 0.75], [0, 1, 2])
pct, ok, _, ids = F.analyze(d)
chk("analyze 判合格", ok, f"pct={pct} ids={ids}")
chk("ph_problem 为空", F.ph_problem(ids) == "", F.ph_problem(ids))

print("\n[2] 0916 事故形态：多插一个 IMG2（4 个占位、ID 重复）")
d2 = mkdoc([0.25, 0.50, 0.70, 0.75], [0, 1, 2, 2])
pct2, ok2, _, ids2 = F.analyze(d2)
chk("analyze 判不合格", not ok2, f"pct={pct2}")
chk("ph_problem 报「重复」（根因优先于数量）", "重复" in F.ph_problem(ids2), F.ph_problem(ids2))
try:
    F.fix(d2)
    chk("fix 拒绝重复 ID（旧实现会静默丢一张图）", False, "未抛异常＝会静默丢图")
except ValueError as e:
    chk("fix 拒绝重复 ID（旧实现会静默丢一张图）", "重复" in str(e), str(e))

print("\n[3] 占位符只有 2 个")
_, ok3, _, ids3 = F.analyze(mkdoc([0.30, 0.60], [0, 1]))
chk("analyze 判不合格", not ok3)
chk("ph_problem 报数量不足", "数量 2" in F.ph_problem(ids3), F.ph_problem(ids3))
try:
    F.fix(mkdoc([0.30, 0.60], [0, 1]))
    chk("fix 拒绝数量不足", False, "未抛异常")
except ValueError as e:
    chk("fix 拒绝数量不足", "数量" in str(e), str(e))

print("\n[4] ID 不是 0/1/2（写成 0/1/3）")
_, ok4, _, ids4 = F.analyze(mkdoc([0.25, 0.50, 0.75], [0, 1, 3]))
chk("analyze 判不合格", not ok4)
chk("ph_problem 报 ID 不是 0/1/2", "0/1/2" in F.ph_problem(ids4), F.ph_problem(ids4))

print("\n[5] 占位全堆在标题后（0908 的老毛病）→ 纠偏后必须合格")
bad = ["# 标题", "", "<!--IMG0-->", "", "<!--IMG1-->", "", "<!--IMG2-->", ""] \
    + [x for i in range(100) for x in (f"第 {i} 段内容行。", "")]
_, okb, _, _ = F.analyze(bad)
chk("纠偏前判不合格", not okb)
fixed = F.fix(bad)
fpct, fok, _, fids = F.analyze(fixed)
chk("纠偏后判合格", fok, f"pct={fpct}")
chk("纠偏后仍是 3 个占位且 ID 唯一", sorted(fids) == [0, 1, 2], str(fids))
chk("纠偏后占位行总数恰为 3", sum(1 for l in fixed if F.PH.match(l.strip())) == 3)

print("\n[6] 乱序写入（IMG2 在前、IMG0 在后）→ 按 ID 归位到 25/50/75")
d6 = mkdoc([0.25, 0.50, 0.75], [2, 0, 1])
f6 = F.fix(d6)
p6, ok6, _, i6 = F.analyze(f6)
chk("按 ID 归位后合格", ok6, f"pct={p6} ids={i6}")
idx = [i for i, l in enumerate(f6) if F.PH.match(l.strip())]
chk("文件里 IMG0→IMG1→IMG2 顺序正确",
    [f6[i].strip() for i in idx] == ["<!--IMG0-->", "<!--IMG1-->", "<!--IMG2-->"],
    str([f6[i].strip() for i in idx]))

print("\n[7] 位置超容差（三个都挤在 40% 附近）→ 只报位置、不报占位符毛病")
_, ok7, _, ids7 = F.analyze(mkdoc([0.35, 0.40, 0.45], [0, 1, 2]))
chk("analyze 判不合格", not ok7)
chk("ph_problem 为空（毛病在位置不在占位符）", F.ph_problem(ids7) == "", F.ph_problem(ids7))

print("\n[8] 完全没有占位符（名单外的文档＝真稿漏插图，必须仍报）")
_, ok8, _, ids8 = F.analyze(["# 标题", "", "正文一行。", ""])
chk("analyze 判不合格", not ok8)
chk("ph_problem 报数量 0", "数量 0" in F.ph_problem(ids8), F.ph_problem(ids8))
chk("ids 为空 → main 会标「无占位符」而不是「占位异常」", ids8 == [], str(ids8))

print("\n[9] 运营文档豁免（0923 消每日假警；关键是豁免不能变成藏问题的洞）")
_n1 = "示例企业A-每日发布结果-20260923.md"
chk("名单命中 + 0 占位符 → 豁免", F.exemptable(_n1, []) == "每日发布结果", str(F.exemptable(_n1, [])))
chk("名单命中 + 有占位符 → 不豁免（它其实是成稿，照常查位置）",
    F.exemptable("示例企业B-媒体发布映射-20260923.md", [0, 1, 2]) is None)
chk("名单命中 + 只插了 1 个占位 → 不豁免（数量毛病也要报出来）",
    F.exemptable("示例企业D-顺企网产品关键词-20260923.md", [1]) is None)
chk("名单外 + 0 占位符 → 不豁免（真稿漏插 3 图是事故，0908/0916 就这么发现的）",
    F.exemptable("示例企业A-某篇正文稿-微信公众号1-20260923.md", []) is None)
_today = ["示例企业A-媒体发布映射-20260923.md", _n1,
          "发布中心-06点定时任务指令-20260923.md", "示例企业B-媒体发布映射-20260923.md",
          "示例企业B-每日发布结果-20260923.md", "示例企业D-顺企网产品关键词-20260923.md"]
_uncov = [n for n in _today if not F.exemptable(n, [])]
chk("0923 实报的 6 个假警文件名全部被名单覆盖", not _uncov, "未覆盖：" + "、".join(_uncov))
chk("名单非空（空名单＝豁免整条失效，属误删）", len(F.NON_ARTICLE_MARKS) > 0)

print(f"\n结果：{len(PASS)}/{len(PASS) + len(FAIL)} 通过")
if FAIL:
    print("失败项：" + "、".join(FAIL))
    sys.exit(1)
