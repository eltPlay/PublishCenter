#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""archive_images.py —— 产物库/图片 分层归位（按类型；1101 用户点名「图片也整理下」）。

规则正本＝`publish-pipeline/references/images-layout.json`：
    顶层文件按文件名前缀归入  发布中心截图/ 方案配图/ 资质证件/ 官网验收/ 品牌资产/ 客户物料/<企业>/ _杂项/
    已有子目录整目录搬进对应类（dirMoves）

⚠ **顶层两项是代码硬依赖，永不移动**（`locked`）：
    cover-pool/              legacy-shunqi-runner.js:659/751 读它当顺企封面池
    example_a-default-cover.png  legacy-shunqi-runner.js:660 读它当默认封面
  挪了这两个，顺企发布当场没有封面可用（提交被静默拦，无 toast）。

只做 rename，不删除任何文件；目标已存在时跳过并计入冲突，绝不覆盖。默认 dry-run。

    runtime\\python\\python.exe publish-pipeline\\scripts\\archive_images.py           # 体检
    runtime\\python\\python.exe publish-pipeline\\scripts\\archive_images.py --apply    # 执行
"""
import json
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from wsroot import WS_ROOT

ROOT = WS_ROOT
IMG = ROOT / '产物库' / '图片'
RULES_PATH = ROOT / 'publish-pipeline' / 'references' / 'images-layout.json'


def main():
    apply = '--apply' in sys.argv
    if not IMG.is_dir():
        sys.exit(f'目录不存在：{IMG}')
    if not RULES_PATH.exists():
        sys.exit(f'规则表缺失：{RULES_PATH}')
    rules = json.loads(RULES_PATH.read_text(encoding='utf-8'))
    locked = set(rules.get('locked', []))
    specs = rules.get('rules', [])
    dir_moves = rules.get('dirMoves', {})

    plan, conflicts, kept = [], [], []
    buckets = Counter()

    # ① 顶层文件：按前缀归位（长前缀优先，避免「示例企业B-」抢走「示例企业B-」）
    for p in sorted(IMG.iterdir()):
        if not p.is_file():
            continue
        if p.name.startswith(('.', '~$')):
            kept.append((p.name, '隐藏/锁文件'))
            continue
        if p.name in locked:
            kept.append((p.name, '代码硬依赖（locked）'))
            continue
        hit = None
        for spec in specs:
            for pref in spec.get('prefixes', []):
                if p.name.startswith(pref) and (hit is None or len(pref) > hit[1]):
                    hit = (spec['dir'], len(pref))
        if not hit:
            kept.append((p.name, '未匹配任何规则，留在原地'))
            continue
        dst = IMG / hit[0] / p.name
        buckets[hit[0]] += 1
        (conflicts if dst.exists() else plan).append((p, dst))

    # ② 已有子目录：整目录搬进对应类
    for p in sorted(IMG.iterdir()):
        if not p.is_dir() or p.name.startswith('.'):
            continue
        if p.name in locked:
            kept.append((p.name + '/', '代码硬依赖（locked）'))
            continue
        # 已经是分类目录（规则里 dir 的一级名）就别再搬，保证幂等
        if p.name in {s['dir'].split('/')[0] for s in specs}:
            continue
        rel = dir_moves.get(p.name)
        if not rel:
            kept.append((p.name + '/', '未登记 dirMoves，留在原地'))
            continue
        dst = IMG / rel
        buckets[rel.split('/')[0]] += sum(1 for x in p.rglob('*') if x.is_file())
        (conflicts if dst.exists() else plan).append((p, dst))

    print(f'扫描 {IMG}')
    print(f'待归位 {len(plan)} 项，冲突 {len(conflicts)}，原地保留 {len(kept)}')
    print('\n=== 归类分布 ===')
    for k, n in sorted(buckets.items(), key=lambda x: -x[1]):
        print(f'  {k:<24} {n:>4} 个文件')
    if kept:
        print('\n=== 原地保留 ===')
        for name, why in kept:
            print(f'  {name:<52} {why}')
    if conflicts:
        print(f'\n=== 冲突（目标已存在，不覆盖）{len(conflicts)} 个 ===')
        for src, dst in conflicts[:10]:
            print(f'  {src.name} -> 已存在 {dst.relative_to(IMG)}')

    if not apply:
        print('\n=== 待搬明细 ===')
        for src, dst in plan:
            print(f'  {src.name}  ->  {dst.relative_to(IMG)}')
        print('\n[dry-run] 未改动任何文件。确认后加 --apply 执行。')
        return

    moved = failed = 0
    for src, dst in plan:
        try:
            dst.parent.mkdir(parents=True, exist_ok=True)
            src.rename(dst)
            moved += 1
        except Exception as e:      # noqa: BLE001
            failed += 1
            print(f'  [失败] {src.name}: {e}')
    print(f'\n已归位 {moved} 项，失败 {failed}，冲突跳过 {len(conflicts)}。')
    if failed:
        sys.exit(1)


if __name__ == '__main__':
    main()
