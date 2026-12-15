#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""docscan.py —— 「某一天有哪些稿」的统一入口（Python 侧）。

1101 起 `产物库/文档/` 按 `企业/YYYY-MM/` 分层（规则表 = `publish-pipeline/references/
products-layout.json`，执行器 = `archive_products.py`）。凡是按日期找稿的脚本都必须走这里，
否则归档后的稿当场扫不到：md2batch 少篇不报错、`fix_img_positions --check` 报 0 篇全绿，
两种都是静默失效。

为什么不无脑递归全目录：`产物库/文档/` 下还并列着 `Agent记忆库/`、`工作日志/`、
`example官网内容批次/` 等非稿件目录，递归进去会把运营文档当稿判红。这里只扫两处：
  ① 第一层平铺文件（兼容尚未归位的旧稿）
  ② 规则表里登记的每个企业目录，及其下一层月份目录

用法：
    from docscan import iter_doc_md
    files = iter_doc_md('*20261130.md')
"""
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
# 本模块可能被 skill 侧脚本 import，故不依赖 wsroot 的深度探测，直接复用它的解析结果
try:
    from wsroot import WS_ROOT
except ImportError:                      # pragma: no cover
    WS_ROOT = HERE.parents[1]

DOC = WS_ROOT / '产物库' / '文档'
RULES = WS_ROOT / 'publish-pipeline' / 'references' / 'products-layout.json'


def enterprise_dirs():
    """规则表里登记的企业目录名（产物库/文档 下的一级目录）。"""
    try:
        data = json.loads(RULES.read_text(encoding='utf-8'))
        return [d for d in data.get('enterprises', {}) if not d.startswith('_')]
    except (OSError, ValueError):
        return []


def iter_doc_md(pattern='*.md', doc_dir=None, include_ops=False):
    """按 pattern 找出稿件 md，覆盖第一层 + 企业/月份两层。

    include_ops=True 时额外纳入 `_运营/<子类>/<月份>/`（报告类脚本用它找运营文档）。
    """
    base = Path(doc_dir) if doc_dir else DOC
    if not base.exists():
        return []
    found = list(base.glob(pattern))
    for ent in enterprise_dirs():
        ent_dir = base / ent
        if not ent_dir.is_dir():
            continue
        found += list(ent_dir.glob(pattern))
        found += list(ent_dir.glob(f'*/{pattern}'))
        # 第三层：`<企业>/_批次/<批次名>/` 这类历史批次留档（1101 起零引用批次目录归企业时新增）。
        # 按日期 glob 时旧批次自然不匹配，不会误进当天批次；但重跑历史批次时能找到。
        found += list(ent_dir.glob(f'*/*/{pattern}'))
    if include_ops:
        found += list(base.glob(f'_运营/*/{pattern}'))
        found += list(base.glob(f'_运营/{pattern}'))
    # 去重（第一层与目录 glob 在极端情况下可能重合）并按路径稳定排序
    return sorted({p for p in found if p.is_file()})


def _selftest():
    """自证：造一个假工作空间，确认归档后的稿仍被找到、非企业目录不被误扫。"""
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / 'ws'
        doc = root / '产物库' / '文档'
        (doc / '示例企业A' / '2026-11').mkdir(parents=True)
        (doc / 'Agent记忆库').mkdir(parents=True)
        (doc / '示例企业A' / '2026-11' / '示例企业A-测试-公众号1-20261130.md').write_text('x', encoding='utf-8')
        (doc / '示例企业D-旧稿-20261130.md').write_text('x', encoding='utf-8')          # 第一层兼容
        (doc / 'Agent记忆库' / '索引-20261130.md').write_text('x', encoding='utf-8')   # 不该被扫
        hit = [p.name for p in iter_doc_md('*20261130.md', doc_dir=doc)]
        assert '示例企业A-测试-公众号1-20261130.md' in hit, f'归档后的稿没扫到: {hit}'
        assert '示例企业D-旧稿-20261130.md' in hit, f'第一层旧稿没扫到: {hit}'
        assert not any('索引-20261130' in h for h in hit), f'非企业目录被误扫: {hit}'
        print('docscan 自测通过：归档稿✅ 第一层✅ 非企业目录不误扫✅')
        print('  （企业白名单读的是真实规则表，本机登记数：%d）' % len(enterprise_dirs()))


if __name__ == '__main__':
    import sys
    if '--selftest' in sys.argv:
        _selftest()
    else:
        print(f'产物库/文档：{DOC}')
        print(f'企业目录 {len(enterprise_dirs())} 个：{"、".join(enterprise_dirs())}')
        print(f'当前 md 总数：{len(iter_doc_md("*.md"))}')
