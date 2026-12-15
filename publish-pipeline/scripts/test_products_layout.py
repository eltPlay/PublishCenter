#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_products_layout.py —— 产物库落位门禁与归档器的分支回归（1130 立）。

为什么要有：1101 立了「企业/月份」分层、归档器与门禁，但门禁**能红的分支**从没被逐个逼出来过。
1130 实测发现四种「放错」里只有「扔在第一层」判负：
  · 企业目录下漏了月份夹层（最不高发也最不刺眼的一种）只报黄 ⇒ selfcheck 只看 ok ⇒ 等于没拦；
  · 未登记的新企业目录、月份下再套一层，门禁**完全不报**；
  · 而班书第八条承诺「漏写路径不用怕，收尾跑归档器会搬对」——归档器当时只扫第一层，
    对上面那种错法搬不动。规则写着有保证、实现覆盖不到，是本工作空间最贵的一类 bug。
本测试把这些分支钉住：改判据、改扫描面、改规则表结构，先跑它。

    runtime\\python\\python.exe publish-pipeline\\scripts\\test_products_layout.py

判据（每条都必须能红，改动时先让它们红一次再改）：
  ① 空库                                                            → ok
  ② 第一层平铺产物文件                                              → 红
  ③ 企业目录下漏月份夹层                                            → 红（1130 由黄改红）
  ④ 归档器 --apply 后 ③ 变绿，且落点是 <企业>/<YYYY-MM>/            → 修得好才算判红合理
  ⑤ 未登记目录（既非企业也非系统目录）                              → 黄不红
  ⑥ systemDirs 里登记的系统目录                                     → 不报（防误伤 Agent记忆库 等）
  ⑦ 月份夹层下再套一层（越层，docscan 扫不到）                      → 黄
  ⑧ 产物库/图片 根目录散落图片                                      → 红
  ⑨ 产物库/图片 未登记类型目录                                      → 黄；已登记类型 → 不报
  ⑩ 归档器不碰系统目录、也不碰企业目录下的 _批次/ 留档              → 文件原地不动
  ⑪ .bak/.pyc 出现在稿件层 → 红；_归档/ 整枝跳过                  → 已归档的旧脚本不误报（1208）
  ⑫ .ref 生成器目录与 Office 锁目录                                → 黄不红（工作中间物，1208）
"""
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
REF = SCRIPTS.parent / 'references'
PY = sys.executable

FAILS = []


def ck(cond, msg):
    print(('  ok   ' if cond else '  FAIL ') + msg)
    if not cond:
        FAILS.append(msg)


def run(script, root, *args):
    env = dict(os.environ, WS_ROOT=str(root), PYTHONUTF8='1', PYTHONIOENCODING='utf-8')
    return subprocess.run([PY, '-B', str(SCRIPTS / script), *args],
                          capture_output=True, text=True, encoding='utf-8',
                          errors='replace', env=env)


def chk(root):
    """跑门禁，返回 (ok, reds, warns)；解析失败时 ok=None（＝采集坏了，判负）。"""
    r = run('check_products_layout.py', root, '--json')
    lines = [l for l in (r.stdout or '').splitlines() if l.strip().startswith('{')]
    if not lines:
        return None, ['门禁没输出 JSON：' + (r.stdout + r.stderr)[:200]], []
    d = json.loads(lines[-1])
    return d.get('ok'), d.get('reds') or [], d.get('warns') or []


def build(tmp):
    root = Path(tmp) / 'ws'
    (root / 'publish-pipeline' / 'references').mkdir(parents=True)
    (root / '产物库' / '文档').mkdir(parents=True)
    (root / '产物库' / '图片').mkdir(parents=True)
    io.open(root / 'publish-pipeline' / 'config.json', 'w', encoding='utf-8').write('{}')
    for n in ('products-layout.json', 'images-layout.json'):
        shutil.copy2(str(REF / n), str(root / 'publish-pipeline' / 'references' / n))
    return root


def put(p, body='x'):
    p.parent.mkdir(parents=True, exist_ok=True)
    io.open(p, 'w', encoding='utf-8').write(body)
    return p


def main():
    tmp = tempfile.mkdtemp(prefix='layout-probe-')
    try:
        root = build(tmp)
        doc = root / '产物库' / '文档'
        img = root / '产物库' / '图片'

        # ① 基线
        ok, reds, warns = chk(root)
        ck(ok is True and not warns, '① 空库判绿（reds=%s warns=%s）' % (reds, warns))

        # ② 第一层平铺
        put(doc / '示例企业A-GEO-方案-20261130.md')
        ok, reds, warns = chk(root)
        ck(ok is False and any('根目录平铺' in r for r in reds), '② 第一层平铺产物文件判红')
        (doc / '示例企业A-GEO-方案-20261130.md').unlink()

        # ③ 企业目录下漏月份夹层（1130 由黄改红）
        leaked = put(doc / '示例企业A' / '示例企业A-漏了月份-20261130.md')
        ok, reds, warns = chk(root)
        ck(ok is False and any('漏了月份夹层' in r for r in reds),
           '③ 企业目录下漏月份夹层判红（改判黄＝门禁对最高发错法失效）')

        # ④ 归档器能把 ③ 修好，落点是 <企业>/<YYYY-MM>/
        run('archive_products.py', root, '--apply')
        want = doc / '示例企业A' / '2026-11' / '示例企业A-漏了月份-20261130.md'
        ck(want.is_file() and not leaked.exists(),
           '④ 归档器 --apply 把漏月份稿下沉到 示例企业A/2026-11/')
        ok, reds, warns = chk(root)
        ck(ok is True and not reds, '④-b 归档后门禁复验转绿（判红的前提＝一条命令就能过）')

        # ⑤ 未登记目录：黄不红
        put(doc / '某新客户' / '2026-11' / 'a.md')
        ok, reds, warns = chk(root)
        ck(ok is True and any('未登记的目录' in w for w in warns),
           '⑤ 未登记的新客户目录报黄不判负')
        shutil.rmtree(str(doc / '某新客户'))

        # ⑥ 系统目录不得误报
        put(doc / 'Agent记忆库' / 'x.md')
        ok, reds, warns = chk(root)
        ck(ok is True and not warns,
           '⑥ systemDirs 登记的系统目录不报（否则 Agent记忆库 天天黄）')
        # ⑩-a 归档器不碰系统目录
        run('archive_products.py', root, '--apply')
        ck((doc / 'Agent记忆库' / 'x.md').is_file(), '⑩-a 归档器不搬系统目录里的文件')
        shutil.rmtree(str(doc / 'Agent记忆库'))

        # ⑦ 越层
        put(doc / '示例企业A' / '2026-11' / '随手夹' / 'a.md')
        ok, reds, warns = chk(root)
        ck(ok is True and any('又套了一层目录' in w for w in warns),
           '⑦ 月份夹层下再套一层报黄（docscan 只扫三层）')
        shutil.rmtree(str(doc / '示例企业A' / '2026-11' / '随手夹'))

        # ⑩-b 企业目录下的 _批次/ 留档不被搬
        kept = put(doc / '示例企业A' / '_批次' / '某批' / 'a.md')
        run('archive_products.py', root, '--apply')
        ck(kept.is_file(), '⑩-b 归档器不搬 _批次/ 里的留档')

        # ⑧ 图片根目录散落
        put(img / '随手截图.png')
        ok, reds, warns = chk(root)
        ck(ok is False and any('图片' in r for r in reds), '⑧ 产物库/图片 根目录散落图片判红')
        (img / '随手截图.png').unlink()

        # ⑨ 图片未登记类型 vs 已登记类型
        put(img / '随手建的类型' / 'a.png')
        ok, reds, warns = chk(root)
        ck(ok is True and any('未登记的类型目录' in w for w in warns),
           '⑨ 图片未登记类型目录报黄（否则塞进自创目录就算归位）')
        shutil.rmtree(str(img / '随手建的类型'))
        put(img / '方案配图' / 'b.png')
        ok, reds, warns = chk(root)
        ck(ok is True and not warns, '⑨-b 已登记的类型目录不报')

        # ⑪ 非文档件 .bak/.pyc → 红；_归档/ 整枝跳过 → 不报
        put(doc / '示例企业A' / '2026-11' / '稿件.md.bak')
        put(doc / '示例企业A' / '2026-11' / '__pycache__' / 'x.pyc')
        ok, reds, warns = chk(root)
        ck(ok is False and any('非文档件' in r for r in reds),
           '⑪ .bak/.pyc 出现在稿件层判红（1208）')
        shutil.rmtree(str(doc / '示例企业A' / '2026-11' / '__pycache__'))
        (doc / '示例企业A' / '2026-11' / '稿件.md.bak').unlink()
        put(doc / '_归档' / '历史留底' / 'x.pyc')
        ok, reds, warns = chk(root)
        ck(ok is True and not reds, '⑪-b _归档/ 整枝跳过（历史留底允许放旧脚本）')
        shutil.rmtree(str(doc / '_归档'))

        # ⑫ .ref 生成器目录与 Office 锁目录 → 黄不红
        put(doc / '.某表.ref' / 'build.py')
        put(doc / '.qoder-office-docx-locks' / 'lock')
        ok, reds, warns = chk(root)
        ck(ok is True and any('.ref 生成器目录' in w for w in warns)
           and any('Office 锁目录' in w for w in warns),
           '⑫ .ref 与锁目录报黄不判负（工作中间物）')
        shutil.rmtree(str(doc / '.某表.ref'))
        shutil.rmtree(str(doc / '.qoder-office-docx-locks'))
    finally:
        try:
            shutil.rmtree(tmp, ignore_errors=True)
        except Exception:
            pass

    total = 16
    print('\ntest_products_layout：%d/%d 通过' % (total - len(FAILS), total))
    return 1 if FAILS else 0


if __name__ == '__main__':
    sys.exit(main())
