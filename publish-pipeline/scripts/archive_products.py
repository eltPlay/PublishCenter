#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""archive_products.py —— 产物库/文档 分层归位（企业 + 月份）。

背景：1101 用户反馈 `产物库/文档/` 平铺 3300+ 文件、找东西靠翻，要求「以后新增内容按规则
放对应文件夹」。之所以长期没人敢搬，是因为 `md2batch.py` / `fix_img_positions.py` 当时只扫
第一层 `产物库/文档/*<日期>.md`，稿子移进子目录发布链路当场断。1101 起这些脚本改成递归扫
（depth 2），搬动才不再是自断链路。

规则（正本 `publish-pipeline/references/products-layout.json`）：
    产物库/文档/<企业>/<YYYY-MM>/<原文件名>          稿件与客户专属资料
    产物库/文档/_运营/<子类>/<YYYY-MM>/<原文件名>     跨企业运营文档

两类扫描面（1130 起）：
    ① 第一层平铺的产物文件 —— 按文件名前缀判定企业与运营子类，再补月份夹层；
    ② `<企业>/` 与 `_运营/<子类>/` 下**漏了月份夹层**直接放的产物文件 —— 就地补月份，
       不改它已有的归属（已经躺在谁的目录里就归谁）。
已有目录（批次目录、Agent记忆库等）保持原位。只做 rename，不删除任何文件；
目标已存在时跳过并计入冲突，绝不覆盖。

    runtime\\python\\python.exe publish-pipeline\\scripts\\archive_products.py           # 体检（默认）
    runtime\\python\\python.exe publish-pipeline\\scripts\\archive_products.py --apply    # 执行
    ... --list-conflicts-only                    # 只看冲突（目标已存在的）
"""
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from wsroot import WS_ROOT

ROOT = WS_ROOT
DOC = ROOT / '产物库' / '文档'
RULES_PATH = ROOT / 'publish-pipeline' / 'references' / 'products-layout.json'

# 文件名里的日期：优先 8 位 YYYYMMDD（取最后一个），退一步 6 位 YYYYMM（如 -202611 台账）
RE_DAY = re.compile(r'(20\d{6})')
RE_MON = re.compile(r'(20\d{2})(0[1-9]|1[0-2])(?!\d)')

# 与 check_products_layout.py 的 PRODUCT_EXT 同口径：只有这些才当「没归位的产物」搬。
# 不按扩展名过滤会把 `_批次/` 之外的活文件（脚本、配置、图片）一起挪走。
PRODUCT_EXT = {'.md', '.docx', '.xlsx', '.xls', '.csv', '.json', '.jsonl', '.txt',
               '.html', '.pdf', '.doc', '.pptx', '.patch', '.tgz'}


def load_rules():
    if not RULES_PATH.exists():
        sys.exit(f'规则表缺失：{RULES_PATH}')
    data = json.loads(RULES_PATH.read_text(encoding='utf-8'))
    # 企业前缀 → 目录名；按前缀长度降序，保证「示例企业A顺企网」先于「示例企业A顺企」、「示例企业FGEO」先于「示例企业F」
    pairs = []
    for ent_dir, prefixes in data.get('enterprises', {}).items():
        for p in prefixes:
            pairs.append((p, ent_dir))
    pairs.sort(key=lambda x: -len(x[0]))
    ops = data.get('operations', [])
    default_op = data.get('defaultOperationDir', '其他')
    ents = [k for k in data.get('enterprises', {}) if not k.startswith('_')]
    return pairs, ops, default_op, ents


def month_of(path):
    """从文件名推断 YYYY-MM；推不出时退回文件修改时间。"""
    name = path.name
    days = RE_DAY.findall(name)
    if days:
        d = days[-1]
        return f'{d[0:4]}-{d[4:6]}'
    mons = RE_MON.findall(name)
    if mons:
        y, mth = mons[-1]
        return f'{y}-{mth}'
    import datetime as dt
    return dt.datetime.fromtimestamp(path.stat().st_mtime).strftime('%Y-%m')


def classify(path, ent_pairs, ops, default_op):
    """返回 (分类键, 相对目录)，分类键用于统计。"""
    name = path.name
    # 备份文件剥掉 .bak / .orig 后缀再判，保证与原稿同目录成对
    probe = re.sub(r'\.(bak|orig|old)$', '', name, flags=re.I)
    # 前缀裸匹配即可：既覆盖「示例企业A-xxx」，也覆盖「示例企业D客户机…」「示例企业BB站…」
    # 这类企业名后不接分隔符的专属文档。ent_pairs 已按前缀长度降序，长前缀先中。
    for prefix, ent_dir in ent_pairs:
        if probe.startswith(prefix):
            return (ent_dir, f'{ent_dir}/{month_of(path)}')
    # 关键词不区分大小写：opencode/OpenCode、Hub/hub 都要命中同一条运营规则
    low = probe.lower()
    for rule in ops:
        for kw in rule.get('keywords', []):
            if kw.lower() in low:
                return (f"_运营/{rule['dir']}", f"_运营/{rule['dir']}/{month_of(path)}")
    return (f'_运营/{default_op}', f'_运营/{default_op}/{month_of(path)}')


def main():
    apply = '--apply' in sys.argv
    conflicts_only = '--list-conflicts-only' in sys.argv
    ent_pairs, ops, default_op, ent_dirs = load_rules()

    if not DOC.exists():
        sys.exit(f'目录不存在：{DOC}')

    flat_files = sorted(p for p in DOC.iterdir() if p.is_file())
    # 1130 补第二类扫描面：`<企业>/` 与 `_运营/<子类>/` 下「漏了月份夹层」直接放的产物文件。
    # 为什么补：1101 的扫描面只有第一层，而「写到 <企业>/ 就停手」恰恰是最不刺眼、最高发的错法；
    # 班书第八条承诺「收尾跑归档器会搬对」在 1130 前只对第一层成立（实测搬不动），
    # 于是门禁判黄（不判负）、归档器不管，两头都不拦。只认登记过的企业目录与 _运营 子类，
    # 不扫 Agent记忆库 / GEO后台成稿 这类系统目录（那里直接放 .md 是正常的）。
    nested = []
    for ent in ent_dirs:
        d = DOC / ent
        if not d.is_dir():
            continue
        for p in sorted(d.iterdir()):
            if p.is_file() and p.suffix.lower() in PRODUCT_EXT \
                    and not p.name.startswith(('~$', '.')):
                nested.append(p)
    op_root = DOC / '_运营'
    if op_root.is_dir():
        for sub in sorted(op_root.iterdir()):
            if not sub.is_dir() or sub.name.startswith(('.', '_')):
                continue
            for p in sorted(sub.iterdir()):
                if p.is_file() and p.suffix.lower() in PRODUCT_EXT \
                        and not p.name.startswith(('~$', '.')):
                    nested.append(p)

    probe_total = len(flat_files) + len(nested)
    skipped = []
    plan = []          # (src, dst)
    conflicts = []
    buckets = Counter()

    for p in flat_files:
        # Word/Excel 打开时产生的锁文件（~$开头）与隐藏文件不参与归位
        if p.name.startswith('~$') or p.name.startswith('.'):
            skipped.append((p.name, '临时/锁文件'))
            continue
        key, rel = classify(p, ent_pairs, ops, default_op)
        dst = DOC / rel / p.name
        if dst.exists():
            conflicts.append((p, dst))
            buckets[key] += 1
            continue
        plan.append((p, dst))
        buckets[key] += 1

    # 第二类：就地补月份夹层，不改它已有的企业/子类归属（文件名里的企业前缀在这里不是判据，
    # 它已经躺在谁的目录里就归谁——重判一次会把人工纠正过的归属又翻回去）。
    for p in nested:
        rel = p.parent.relative_to(DOC).as_posix()
        dst = DOC / rel / month_of(p) / p.name
        buckets[rel] += 1
        if dst.exists():
            conflicts.append((p, dst))
        else:
            plan.append((p, dst))

    print(f'扫描 {DOC}')
    print(f'待归位候选 {probe_total} 个（第一层平铺 {len(flat_files)} ＋ 漏月份夹层 {len(nested)}）：'
          f'待搬 {len(plan)}，冲突 {len(conflicts)}，跳过 {len(skipped)}')
    print('\n=== 归类分布 ===')
    for key, n in sorted(buckets.items(), key=lambda x: -x[1]):
        print(f'  {key:<28} {n:>5}')

    if conflicts:
        print(f'\n=== 冲突（目标已存在，不覆盖）{len(conflicts)} 个 ===')
        for src, dst in conflicts[:20]:
            print(f'  {src.name}  ->  已存在 {dst.relative_to(DOC)}')
        if len(conflicts) > 20:
            print(f'  ...另 {len(conflicts) - 20} 个')

    if skipped:
        print(f'\n=== 跳过 {len(skipped)} 个 ===')
        for name, why in skipped[:10]:
            print(f'  {name}  ({why})')

    if conflicts_only:
        return

    if not apply:
        print('\n=== 待搬明细（前 40 条，按 源 -> 目标）===')
        for src, dst in plan[:40]:
            print(f'  {src.name}\n      -> {dst.relative_to(DOC)}')
        if len(plan) > 40:
            print(f'  ...另 {len(plan) - 40} 条')
        print('\n[dry-run] 未改动任何文件。确认后加 --apply 执行。')
        return

    moved = failed = 0
    for src, dst in plan:
        try:
            dst.parent.mkdir(parents=True, exist_ok=True)
            src.rename(dst)          # 同盘 rename，原子操作；不覆盖（冲突已在上游排除）
            moved += 1
        except Exception as e:       # noqa: BLE001 —— 单个失败不影响其余，最后汇总
            failed += 1
            print(f'  [失败] {src.name}: {e}')
    print(f'\n已归位 {moved} 个文件，失败 {failed} 个，冲突跳过 {len(conflicts)} 个。')
    if failed:
        sys.exit(1)


if __name__ == '__main__':
    main()
