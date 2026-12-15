#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_products_layout.py —— 产物库/文档 落位门禁。

1101 立。背景：`产物库/文档/` 平铺过 3313 个文件，找东西全靠翻，用户明确要求
「以后新增内容按规则放对应文件夹」。归档器是 `archive_products.py`（规则表
`publish-pipeline/references/products-layout.json`），但**归档器存在 ≠ 没人再往根目录扔**——
纯文本约定在批量创作里默认会被漏掉，本脚本是那个机器门。

判据：
  1. 第一层出现产物文件（.md/.docx/.xlsx/.json/.csv/.txt/.html/.pdf）→ 红
     例外：`~$` 开头的 Office 锁文件、`.` 开头的隐藏文件（Word 打开时必然出现，不该判负）
  2. 企业目录下出现非 `YYYY-MM` 命名的子目录 → 黄（月份夹层是规则的一部分）
  3. `_运营/` 下出现未登记的子类目录 → 黄
  4. `产物库/图片/` 第一层出现散落图片 → 红（1101 用户点名「图片也整理下」，归档器
     `archive_images.py`／规则表 `images-layout.json`）
     例外：规则表 `locked` 里的两项——`cover-pool/` 与 `example_a-default-cover.png`，
     它们是 `legacy-shunqi-runner.js` 封面池轮转逻辑里的 `poolDir`／`cover` 两个常量
     （`产物库/图片/cover-pool` 与 `产物库/图片/example_a-default-cover.png`）的代码硬依赖，
     挪了顺企发布没有封面可用
  5. `产物库/文档`（`_归档/` 整枝跳过）里出现 `.bak`／`.pyc` 非文档件 → 红；
     `.ref` 生成器目录与 `.qoder-office-docx-locks` 锁目录 → 黄（工作中间物，不该混在稿件层）

    runtime\\python\\python.exe publish-pipeline\\scripts\\check_products_layout.py
    ... --json        机器可读输出（selfcheck 1be 用）
"""
import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from wsroot import WS_ROOT

ROOT = WS_ROOT
DOC = ROOT / '产物库' / '文档'
IMG = ROOT / '产物库' / '图片'
RULES = ROOT / 'publish-pipeline' / 'references' / 'products-layout.json'
IMG_RULES = ROOT / 'publish-pipeline' / 'references' / 'images-layout.json'

# 产物文件类型：出现在第一层就是「没归位」
PRODUCT_EXT = {'.md', '.docx', '.xlsx', '.xls', '.csv', '.json', '.jsonl', '.txt',
               '.html', '.pdf', '.doc', '.pptx', '.patch', '.tgz'}
IMG_EXT = {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.ico'}
RE_MONTH = re.compile(r'^20\d{2}-(0[1-9]|1[0-2])$')


def main():
    as_json = '--json' in sys.argv
    reds, warns = [], []

    if not DOC.exists():
        print(f'[error] 目录不存在：{DOC}')
        return 2

    try:
        rules = json.loads(RULES.read_text(encoding='utf-8'))
    except (OSError, ValueError) as e:
        print(f'[error] 规则表读不动：{RULES}（{e}）')
        return 2
    ents = [d for d in rules.get('enterprises', {}) if not d.startswith('_')]
    sys_dirs = set((rules.get('systemDirs') or {}).get('dirs') or [])
    op_dirs = {r['dir'] for r in rules.get('operations', [])}
    op_dirs.add(rules.get('defaultOperationDir', '其他'))

    # ① 第一层不得有产物文件
    stray = []
    for p in sorted(DOC.iterdir()):
        if not p.is_file():
            continue
        if p.name.startswith('~$') or p.name.startswith('.'):
            continue                      # Office 锁文件 / 隐藏文件，不算违规
        if p.suffix.lower() in PRODUCT_EXT:
            stray.append(p.name)
    if stray:
        reds.append('根目录平铺 %d 个产物文件（应归入 企业/YYYY-MM 或 _运营/子类/YYYY-MM）：%s%s'
                    % (len(stray), '、'.join(stray[:6]), ' 等' if len(stray) > 6 else ''))

    # ①-b 产物库/图片 第一层不得散落图片（locked 两项是代码硬依赖，必须放过）
    img_locked = set()
    try:
        img_locked = set(json.loads(IMG_RULES.read_text(encoding='utf-8')).get('locked', []))
    except (OSError, ValueError):
        warns.append('images-layout.json 读不动，图片 locked 白名单按空集处理（可能误报 cover-pool）')
    img_stray = []
    if IMG.is_dir():
        for p in sorted(IMG.iterdir()):
            if p.name in img_locked or p.name.startswith(('.', '~$')):
                continue
            if p.is_file() and p.suffix.lower() in IMG_EXT:
                img_stray.append(p.name)
    if img_stray:
        reds.append('产物库/图片 根目录散落 %d 张图（应归入 发布中心截图/方案配图/客户物料/…）：%s%s'
                    % (len(img_stray), '、'.join(img_stray[:6]), ' 等' if len(img_stray) > 6 else ''))

    # ①-c 非文档件：.bak/.pyc 判红，.ref 生成器目录与 Office 锁目录判黄。
    # 背景（1208）：109 个 .bak、23 个 .pyc、25 个 .py 与两个 .ref/build.py 生成器目录
    #   混在稿件层。_归档/ 是合法归档位（历史留底允许放旧脚本），整枝跳过，避免把已归档的
    #   `_归档/历史留底/.../data/*.py` 反复报红。
    bak_pyc, ref_dirs, lock_dirs = [], [], []
    if DOC.is_dir():
        for cur, walk_dirs, names in os.walk(DOC):
            rel = os.path.relpath(cur, DOC)
            if rel != '.' and rel.split(os.sep)[0] == '_归档':
                walk_dirs[:] = []
                continue
            walk_dirs[:] = [d for d in walk_dirs if d != '_归档']
            for d in walk_dirs:
                relp = d if rel == '.' else os.path.join(rel, d)
                low = d.lower()
                if low.endswith('.ref'):
                    ref_dirs.append(relp)
                elif low.startswith('.qoder-office-docx-locks'):
                    lock_dirs.append(relp)
            for fn in names:
                if fn.lower().endswith(('.bak', '.pyc')):
                    bak_pyc.append(fn if rel == '.' else os.path.join(rel, fn))
    if bak_pyc:
        reds.append('产物库/文档 里混进 %d 个非文档件（.bak/.pyc，应移入 _归档/历史留底）：%s%s'
                    % (len(bak_pyc), '、'.join(bak_pyc[:6]), ' 等' if len(bak_pyc) > 6 else ''))
    if ref_dirs:
        warns.append('产物库/文档 里有 %d 个 .ref 生成器目录（工作中间物，建议移入 _归档/历史留底）：%s'
                     % (len(ref_dirs), '、'.join(ref_dirs[:6])))
    if lock_dirs:
        warns.append('产物库/文档 里有 %d 个 Office 锁目录（.qoder-office-docx-locks，Word 打开时自建）：%s'
                     % (len(lock_dirs), '、'.join(lock_dirs[:6])))

    # ② 企业目录的第二层必须是 YYYY-MM
    leak = []                          # 漏月份夹层：1130 起判红（理由见下方 reds.append）
    for ent in ents:
        ent_dir = DOC / ent
        if not ent_dir.is_dir():
            continue
        for sub in sorted(ent_dir.iterdir()):
            if sub.is_dir() and sub.name.startswith('_'):
                continue                  # `_批次/`＝该客户的历史批次留档夹层，合法（不是月份也不是散落）
            if sub.is_dir() and not RE_MONTH.match(sub.name):
                warns.append('企业目录 %s 下出现非月份子目录：%s' % (ent, sub.name))
            elif sub.is_dir():
                # 1130 补：月份夹层下再套一层＝越层。docscan 只认「第一层＋企业/月份＋企业/_批次/批次名」
                # 三层；套到第四层时按日期找稿会静默扫不到（症状＝批次少篇但不报错）。
                for deep in sorted(sub.iterdir()):
                    if deep.is_dir():
                        warns.append('%s/%s 下又套了一层目录：%s（docscan 只扫三层）'
                                     % (ent, sub.name, deep.name))
            elif sub.is_file() and sub.suffix.lower() in PRODUCT_EXT:
                if not (sub.name.startswith('~$') or sub.name.startswith('.')):
                    leak.append('%s/%s' % (ent, sub.name))
    if leak:
        # 1130 由黄改红：写到 `<企业>/` 就停手是高发错法（不像「扔第一层」那么刺眼），而它此前
        # 只算黄 ⇒ selfcheck 不判负 ⇒ 等于没拦；归档器 1130 起已能把它下沉进月份夹层，
        # 所以判红是「跑一条 --apply 就能过」，不是刁难。
        reds.append('企业目录下直接放了 %d 个产物文件（漏了月份夹层，应 <企业>/<YYYY-MM>/）：%s%s'
                    % (len(leak), '、'.join(leak[:5]), ' 等' if len(leak) > 5 else ''))

    # ②-b 第一层出现既不是企业、也不是系统目录的目录（1130 补）
    # 为什么：新客户没登记进本表 ⇒ 归档器不按它归类、按企业找稿会漏，而此前门禁压根不看它。
    # 只报黄不判负——新建客户目录本身合理，缺的是「登记」这一动作。
    known = set(ents) | sys_dirs
    if DOC.is_dir():
        for d in sorted(DOC.iterdir()):
            if not d.is_dir() or d.name in known:
                continue
            if d.name.startswith(('_', '.')):
                continue                  # `_运营/_归档` 等内部位
            warns.append('未登记的目录：%s（是企业就登记进 products-layout.json 的 enterprises，'
                         '是系统目录就登记进 systemDirs；不登记＝归档器不认、按企业找稿会漏）' % d.name)

    # ③ _运营 子类必须是登记过的
    op_root = DOC / '_运营'
    if op_root.is_dir():
        for sub in sorted(op_root.iterdir()):
            if sub.is_dir() and sub.name not in op_dirs:
                warns.append('_运营 下出现未登记子类：%s（登记处＝products-layout.json 的 operations）' % sub.name)

    # ③-b 产物库/图片 第一层的类型目录必须登记过（1130 补：此前只查「根目录散落图片」，
    # 于是随手建一个 `新类型/` 把图塞进去就算归位了，归档器与门禁双双不管）。
    img_top = set()
    try:
        for r in json.loads(IMG_RULES.read_text(encoding='utf-8')).get('rules', []):
            d = str(r.get('dir') or '')
            if d:
                img_top.add(d.split('/')[0])
    except (OSError, ValueError):
        pass
    if IMG.is_dir() and img_top:
        for d in sorted(IMG.iterdir()):
            if not d.is_dir() or d.name in img_top or d.name in img_locked:
                continue
            if d.name.startswith(('_', '.')):
                continue                  # 内部位（`_杂项` 已登记，走上面的 in img_top）
            warns.append('产物库/图片 下出现未登记的类型目录：%s（登记处＝images-layout.json 的 rules）' % d.name)

    ok = not reds
    if as_json:
        print(json.dumps({'ok': ok, 'reds': reds, 'warns': warns,
                          'stray': len(stray), 'imgStray': len(img_stray),
                          'nonDoc': len(bak_pyc), 'refDirs': len(ref_dirs),
                          'lockDirs': len(lock_dirs)}, ensure_ascii=False))
    else:
        for r in reds:
            print('[red]   ' + r)
        for w in warns:
            print('[warn]  ' + w)
        if ok:
            print('[ok]    产物库 落位正常：文档根目录无平铺文件（%d 个企业目录按月分层）、图片根目录无散落图' % len(ents))
            if warns:
                print('        （另有 %d 条黄项）' % len(warns))
        else:
            print('\n处置：runtime\\python\\python.exe publish-pipeline\\scripts\\archive_products.py --apply')
            print('      runtime\\python\\python.exe publish-pipeline\\scripts\\archive_images.py --apply')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
