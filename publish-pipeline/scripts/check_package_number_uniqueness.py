# -*- coding: utf-8 -*-
r"""check_package_number_uniqueness.py —— 同一个更新包版本号，跨层必须逐字节同一份内容。

为什么要有（1106）：更新包的名字**就是版本号**（PublishCenter-update-<号>.zip），所以同一目录里
同号包不能共存——复灌＝把前一份就地覆盖。跨层（仓内 发布更新包/ ↔ 暂存位 ↔ 介质）却可以各留一份，
于是「r45」在三处可能是两种字节：谁吃了哪一份只有哈希知道。selfcheck 里那条「版本滞后」的红测的是
提交笔数（并发下必然漂），这一条测的是**产物本身**。

三层各自的根：仓内＝工作空间根；暂存位与介质根都从 repo-local git config 反推
（`publishcenter.backupPath` / `publishcenter.usbPath` 上两级 ＋ `config.json → usbBackup.workspaceSubdir`），
判据正本＝`tidy_workspace.handoff_root()`——本脚本**不写盘符、不抄第二份反推**。

三条口径：
1. 只比**同一号在多处都存在**的那几份；某层缺号属正常（还没铺盘/刚清完），不判负。
2. 某一层整个读不到 ⇒ 如实说「本轮没看这一层」，绝不把「没比」写成「一致」（fail-closed 的措辞口径）。
3. 判据本身要能红：`--selftest` 用临时夹具造「同号不同字节」，必须抓到；再造「单层缺号」，必须放行。

用法：
  runtime\python\python.exe -X utf8 publish-pipeline\scripts\check_package_number_uniqueness.py [--json] [--selftest]
退出码：0＝无同号冲突 / 1＝有冲突（点名到号与两处哈希）/ 2＝脚本自身跑不动
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)                      # publish-pipeline/
WS = os.path.dirname(ROOT)                        # 工作空间根
if HERE not in sys.path:
    sys.path.insert(0, HERE)

PKG_RE = re.compile(r'^PublishCenter-update-(\d{4}\.\d{2}\.\d{2}-r\d+)\.zip$')


def sha256_of(path, chunk=1 << 20):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for blk in iter(lambda: f.read(chunk), b''):
            h.update(blk)
    return h.hexdigest()


def layers(ws=WS):
    """返回 [(层名, 包目录, present, note)]；present=False 的层照实进报告，不许当「干净」。"""
    out = [('仓内', os.path.join(ws, '发布更新包'), True, '')]
    try:
        import tidy_workspace as tw
    except Exception as e:                      # 判据自身坏了要响亮，不能退化成「只看仓内」
        return out + [('暂存位/介质', None, False, 'tidy_workspace 读不到：%s' % e)]
    for key, label in (('publishcenter.backupPath', '暂存位'), ('publishcenter.usbPath', '介质')):
        try:
            media_root = tw.handoff_root(root=ws, key=key,
                                         legacy=('backup' if 'backup' in key else 'usb'))
        except Exception as e:
            media_root, note = None, '反推异常：%s' % str(e)[:60]
            out.append((label, None, False, note))
            continue
        if not media_root:
            out.append((label, None, False, '配置读不到或路径不存在 ⇒ 这一层本轮不看'))
            continue
        # handoff_root() 返回的**已经是交付物根**（内部含 usbBackup.workspaceSubdir），别再套一层 workspace——
        # 第一版就是这么写的，结果两条介质层全部「目录不存在」，判据静默退化成只看仓内（F5 那条病）。
        pkg_dir = os.path.join(str(media_root), '发布更新包')
        if not os.path.isdir(pkg_dir):
            out.append((label, pkg_dir, False, '目录不存在（还没铺过包？）'))
        else:
            out.append((label, pkg_dir, True, ''))
    return out


def scan(dirs):
    """{版本: [(层名, 路径, sha256)]}——只收能读到的层。"""
    by_ver = {}
    for label, d in dirs:
        if not d or not os.path.isdir(d):
            continue
        for name in sorted(os.listdir(d)):
            m = PKG_RE.match(name)
            if not m:
                continue
            p = os.path.join(d, name)
            try:
                sha = sha256_of(p)
            except OSError as e:
                by_ver.setdefault(m.group(1), []).append((label + '(读失败)', p, str(e)[:40]))
                continue
            by_ver.setdefault(m.group(1), []).append((label, p, sha))
    return by_ver


def conflicts(by_ver):
    out = []
    for ver, rows in sorted(by_ver.items()):
        shas = {r[2] for r in rows if r[2] not in ('',)}
        if len(rows) >= 2 and len(shas) >= 2:
            out.append((ver, rows))
    return out


def report(ws=WS, as_json=False):
    lay = layers(ws)
    dirs = [(label, d) for label, d, present, _n in lay if present]
    by_ver = scan(dirs)
    conf = conflicts(by_ver)
    absent = [(label, note) for label, _d, present, note in lay if not present]
    # 同号只出现在一层＝正常（还没铺开），单列出来给人看形状，不判负
    single = [v for v, rows in by_ver.items() if len(rows) < 2]
    res = {'layers': [{'name': l, 'present': p, 'note': nt,
                       'dir': (d if p else None)} for l, d, p, nt in lay],
           'versions': {v: [{'layer': r[0], 'sha256': r[2][:16]} for r in rows]
                        for v, rows in sorted(by_ver.items())},
           'conflicts': [{'version': v, 'where': [(r[0], r[2][:16], r[1]) for r in rows]}
                         for v, rows in conf],
           'single_layer_versions': sorted(single),
           'layers_not_checked': absent}
    if as_json:
        print(json.dumps(res, ensure_ascii=False))
        return 1 if conf else 0
    total = sum(len(v) for v in by_ver.values())
    print('扫描 %d 个层（未看：%s）；版本 %d 个、包 %d 份'
          % (sum(1 for _l, d, p, _n in lay if p and d), '、'.join(l for l, _n in absent) or '无',
             len(by_ver), total))
    if absent:
        for l, nt in absent:
            print('  ℹ %s 这一轮不看：%s' % (l, nt))
    if conf:
        for v, rows in conf:
            print('  ❌ 同号不同内容 %s：' % v)
            for label, path_, sha in rows:
                print('       %s  %s  %s' % (label, sha[:16], path_))
        print('结论：同号包跨层字节不一致 ⇒ 目标机按号无法知道吃的是哪一份（处置＝把旧那一份改名留底，'
              '别再复灌）')
        return 1
    print('结论：同号必同内容（冲突 0）；只在单层出现的号 %d 个属正常（还没铺到别的层）' % len(single))
    return 0


# ── 自测：判据必须能红（临时夹具，不碰真目录）────────────────────────────
def selftest():
    tmp = tempfile.mkdtemp(prefix='pkg_uniq_selftest_')
    ok = True
    try:
        a = os.path.join(tmp, 'A', '发布更新包')
        b = os.path.join(tmp, 'B', '发布更新包')
        os.makedirs(a); os.makedirs(b)
        name = 'PublishCenter-update-2099.01.01-r7.zip'
        io_write(os.path.join(a, name), b'one')
        io_write(os.path.join(b, name), b'two')
        c = conflicts(scan([('A', a), ('B', b)]))
        if len(c) != 1:
            print('  [NG] 同号不同字节必须判冲突'); ok = False
        else:
            print('  [OK] 同号不同字节判冲突（能红）')
        # 变异对照：两处一致 ⇒ 不许判冲突
        io_write(os.path.join(b, name), b'one')
        if conflicts(scan([('A', a), ('B', b)])):
            print('  [NG] 逐字节相同却判冲突＝误报'); ok = False
        else:
            print('  [OK] 同号同内容放行（不是永远红的空壳）')
        # 单层缺号 ⇒ 放行
        os.remove(os.path.join(b, name))
        if conflicts(scan([('A', a), ('B', b)])):
            print('  [NG] 只有一层有这一号，不该判冲突'); ok = False
        else:
            print('  [OK] 单层独有的号不判负')
        # 名字不合式的一律不收（别把 prune-report/临时件当包）
        io_write(os.path.join(a, 'prune-report-20990101.json'), b'{}')
        io_write(os.path.join(a, 'PublishCenter-V99.zip'), b'full')
        if scan([('A', a)]).keys() != {'2099.01.01-r7'}:
            print('  [NG] 扫描面收进了非更新包文件'); ok = False
        else:
            print('  [OK] 扫描面只有更新包两族名（整体包与报表不进面）')
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print('自测结果：%s' % ('全部通过' if ok else '有失败'))
    return 0 if ok else 1


def io_write(path, data):
    with open(path, 'wb') as f:
        f.write(data)


def main():
    ap = argparse.ArgumentParser(description='同号更新包跨层逐字节对账（判据正本＝本脚本）')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--selftest', action='store_true')
    a = ap.parse_args()
    if a.selftest:
        return selftest()
    try:
        return report(WS, as_json=a.json)
    except Exception as e:
        print('跑不动: %s' % e)
        return 2


if __name__ == '__main__':
    sys.exit(main())
