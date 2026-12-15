# -*- coding: utf-8 -*-
"""
fix_img_positions.py —— 正文配图占位位置纠偏（配图穿插规则：约 25% / 50% / 75%）

背景：0908 批次 15 篇成稿把 <!--IMG0--> 直接放在 H1 标题之后、正文第一段之前，
      首图落在 1-8%，违反 AGENTS.md「配图穿插规则」（禁止堆砌在最前面/最后面）。
      本脚本把占位重新锚定到正文档位，避免人工逐篇改。

用法：
  python fix_img_positions.py --check 20260908          # 只体检，不改文件
  python fix_img_positions.py --apply 20260908          # 纠偏并写回（自动 .bak 备份）
  python fix_img_positions.py --check 20260908 --tol 10 # 容差 ±10%（默认 12）
  python fix_img_positions.py --apply 20260908 --files "影子值班,双通道去重"  # 只处理文件名含关键词的篇（同日多批防误动早批）

规则：
  - 正文 = H1 之后的所有行（含文末公司介绍段）
  - 目标位置 = 25% / 50% / 75%，落点选目标行之后最近的「空行」，占位插在空行之后
  - 落点必须：①不在代码围栏 ``` 内 ②下一行非空且不是标题/分隔线 ③相邻占位不挨着

非成稿文档豁免（0923 定，消每日假警）：
  - 本脚本按「文件名含该日期」扫 产物库/文档/ 全目录，于是每天会把运营文档（结果表/映射表/指令/
    关键词表）一并扫进来。它们本就没有正文配图，0923 前每天固定报 6 条 `[无占位符]`，
    把真正的稿件问题淹掉。
  - 现按文件名豁免 NON_ARTICLE_MARKS 命中的文档，**但只在它 0 个占位符时豁免**：一旦出现占位符，
    说明它其实是成稿（或有人把稿子写进了运营文档），照常检查。
    ⇒ 豁免不可能被用来藏一个真实的配图问题。
  - 为什么不放宽成「0 占位符一律放过」：一篇真稿件漏插 3 张图是**必须报**的事故
    （0908 首图堆在最前面、0916 重复 ID 静默丢图，两次都是这么发现的）。
  - 豁免条数与名单在输出里打印（不静默）；新增一类运营文档就往 NON_ARTICLE_MARKS 加一条。
"""
import sys
import re
import shutil
from pathlib import Path

# 0922 M0：原来写死 D:/path/to/workspace —— 副本里配图门禁会去改**老空间**的稿（静默）。
#   改由同目录的 wsroot.py 从自身位置反推。
sys.path.insert(0, str(Path(__file__).resolve().parent))
from wsroot import WS_ROOT as ROOT
DOC = ROOT / "产物库" / "文档"
# 1101 起产物按「企业/YYYY-MM」分层：只扫第一层会在归档后报「0 篇」并全绿，属静默失效
from docscan import iter_doc_md
TARGETS = (0.25, 0.50, 0.75)
PH = re.compile(r"^<!--IMG(\d+)-->\s*$")
# 运营文档（非成稿）的文件名片段：按日期扫全目录时会一并扫进来，它们没有正文配图。
# 只在「0 个占位符」时豁免——出现占位符就照常检查（详见文件头「非成稿文档豁免」）。
# 新增一类运营文档就往这里加一条，别改判据本身。
NON_ARTICLE_MARKS = ("媒体发布映射", "每日发布结果", "定时任务指令", "顺企网产品关键词", "公众号阅读量归因", "工作空间瘦身",
                     "客户机发布状态", "客户机部署执行手册", "申诉文案",
                     "选题计划", "顺企标题", "自媒体创作")  # 1106 补：选题计划 md 与选题计划微调记录 md 是运营文档（0 占位符属正常）；
                     # 1111 补：顺企网标题台账（示例企业E-顺企标题-YYYYMMDD.md）同属运营文档，只登记标题、没有正文配图；
                     # 1115 补：示例企业E自媒体创作班每日结果文档（示例企业E-自媒体创作-YYYYMMDD.md，任务书 §7 规定文件名）
                     # 同属运营文档，只列平台/标题/字数/门禁结论，没有正文配图；
                     # 只在「0 个占位符」时豁免，出现占位符照常检查（见函数 exemptable 的说明）


def body_range(lines):
    """返回正文起止（H1 之后）"""
    for i, l in enumerate(lines):
        if l.startswith("# "):
            return i + 1, len(lines)
    return 0, len(lines)


def fence_map(lines):
    """标记每行是否处于代码围栏内"""
    inside, flags = False, []
    for l in lines:
        if l.strip().startswith("```"):
            flags.append(True)          # 围栏行本身也视为不可插入
            inside = not inside
            continue
        flags.append(inside)
    return flags


def is_bad_next(lines, i):
    nxt = lines[i + 1] if i + 1 < len(lines) else ""
    s = nxt.strip()
    return (not s) or s.startswith(("#", "---", "```", "|", "<!--IMG"))


def find_slot(lines, fenced, start, end, used):
    """从 start 双向就近找可插入的空行下标（占位插在该空行之后）。

    双向的原因：CSDN 类技术稿 25% 处常恰好落在代码围栏内，只往后搜会被推到 45% 以外。
    """
    i = max(start, 1)

    def usable(k):
        return (0 < k < end - 1) and (not lines[k].strip()) and (not fenced[k]) \
            and (not fenced[k + 1]) and (not is_bad_next(lines, k)) \
            and (k not in used) and (k + 1 not in used)

    for off in range(0, end):
        if usable(i + off):
            return i + off
        if usable(i - off):
            return i - off
    return None


def analyze(lines, tol=12):
    b0, b1 = body_range(lines)
    n = b1 - b0
    pos = [(i, l.strip()) for i, l in enumerate(lines) if PH.match(l.strip())]
    ids = [int(PH.match(l).group(1)) for _, l in pos]
    pct = [round((i - b0) / n * 100) for i, _ in pos] if n else []
    ok = (not ph_problem(ids)) and len(pct) == 3 \
        and all(abs(p - t * 100) <= tol for p, t in zip(pct, TARGETS))
    return pct, ok, (b0, b1), ids


def ph_problem(ids):
    """占位符本身的毛病（先于位置检查）：ID 重复 / 数量不是 3 / 不是 0/1/2。

    顺序有意为之：**重复 ID 先判**——0916 事故形态是「4 个占位、其中 IMG2 出现两次」，
    只报「数量 4」会让人以为是多插了一张无关的图，其实根因是同一张图插了两次。
    """
    if len(set(ids)) != len(ids):
        return f"占位符 ID 重复：{ids}（重复 ID 会让同一张图插两次且不报错）"
    if len(ids) != 3:
        return f"占位符数量 {len(ids)}（应恰 3 个）"
    if sorted(ids) != [0, 1, 2]:
        return f"占位符 ID 不是 0/1/2：{ids}"
    return ""


def fix(lines):
    b0, b1 = body_range(lines)
    n = b1 - b0
    fenced = fence_map(lines)
    phs = [l.strip() for l in lines if PH.match(l.strip())]
    ids = [int(PH.match(ph).group(1)) for ph in phs]
    prob = ph_problem(ids)
    if prob:
        # 旧实现用 zip(phs, TARGETS) —— 占位符多于 3 个时**多的那个会被静默丢掉**（图上少一张）
        raise ValueError(prob)
    kept = [l for l in lines if not PH.match(l.strip())]
    # 删占位后重算（H1 位置不变，正文长度变化）
    b0n = b0
    n2 = len(kept) - b0n
    used, inserts = set(), []
    for ph in sorted(phs, key=lambda x: int(PH.match(x).group(1))):
        t = TARGETS[int(PH.match(ph).group(1))]      # 目标位次按 **ID** 定，不按文档出现顺序
        start = b0n + int(n2 * t)
        slot = find_slot(kept, fenced if len(fenced) == len(kept) else fence_map(kept),
                         start, len(kept), used)
        if slot is None:
            slot = find_slot(kept, fence_map(kept), b0n + 1, len(kept), used)
        if slot is None:
            raise RuntimeError("找不到可用插入点")
        used.add(slot)
        inserts.append((slot, ph))
    for slot, ph in sorted(inserts, reverse=True):
        kept[slot + 1:slot + 1] = [ph, ""]
    return kept


def exemptable(name, ids):
    """运营文档（非成稿）豁免判定：文件名命中 NON_ARTICLE_MARKS **且** 全文 0 个占位符。
    一旦出现占位符就照常检查 —— 豁免不会被用来藏一个真实的配图问题。
    命中返回该名单片段，否则返回 None。"""
    if ids:
        return None
    return next((m for m in NON_ARTICLE_MARKS if m in name), None)


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        sys.exit(1)
    mode = "--apply" if "--apply" in args else "--check"
    tol = 12
    if "--tol" in args:
        tol = int(args[args.index("--tol") + 1])
    dates = [a for a in args if re.fullmatch(r"\d{8}", a)]
    if not dates:
        print("请给出日期，如 20260908")
        sys.exit(1)

    files = iter_doc_md(f"*{dates[0]}.md", doc_dir=DOC)
    if "--files" in args:
        only = [x.strip() for x in args[args.index("--files") + 1].split(",") if x.strip()]
        files = [f for f in files if any(k in f.name for k in only)]
    bad, changed, exempt = [], [], []
    for f in files:
        lines = f.read_text(encoding="utf-8").split("\n")
        pct, ok, _, ids = analyze(lines, tol)
        if ok:
            continue
        if exemptable(f.name, ids):
            exempt.append(f.name)
            continue
        bad.append((f, pct, ph_problem(ids), ids))
        if mode == "--apply":
            shutil.copy2(f, str(f) + ".bak")
            try:
                new = fix(lines)
            except ValueError as e:
                print(f"  [跳过·占位符异常] {f.name[:40]:42s} {e} —— 请人工修好再跑（未改动，.bak 可删）")
                continue
            f.write_text("\n".join(new), encoding="utf-8")
            npct, nok, _, nids = analyze(new, tol)
            changed.append((f, pct, npct, nok, ph_problem(nids)))

    print(f"扫描 {len(files)} 篇，位置不合格 {len(bad)} 篇（容差 ±{tol}%，目标 25/50/75）")
    if exempt:
        # 打印出来，不静默：豁免了多少、是哪几篇，一眼能核（名单见 NON_ARTICLE_MARKS）
        print(f"  已豁免 {len(exempt)} 篇运营文档（非成稿、0 占位符，不计不合格）：" + "、".join(exempt))
    print()
    if mode == "--check":
        for f, pct, prob, ids in bad:
            # 走到这里的 0 占位符＝名单外的文档没配图，仍要人工确认是不是真漏插了
            tag = "无占位符" if not ids else ("占位异常" if prob else "需修")
            print(f"  [{tag}] {f.name[:44]:46s} 当前 {pct}" + (f"  ⚠ {prob}" if prob else ""))
        if not bad:
            print("  全部合格")
        return
    for f, old, new, nok, prob in changed:
        print(f"  [{'OK' if nok else '仍偏'}] {f.name[:44]:46s} {old} -> {new}  备份 {f.name}.bak" + (f"  ⚠ {prob}" if prob else ""))
    print("\n已写回。确认无误后可删除 .bak：")
    print(f'  python -c "import glob,os;[os.remove(p) for p in glob.glob(r\'{DOC}\\*.md.bak\')]"')


if __name__ == "__main__":
    main()
