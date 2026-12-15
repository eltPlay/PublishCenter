# -*- coding: utf-8 -*-
"""what_package.py —— 一条命令判断 zip 是「增量更新包」还是「整体迁移包」，并给出下一步。

为什么要有：两个包用途互斥，长得都像「一个 zip」。文件名能骗人（改过名的、从别处拷来的），
判据必须落在包内条目上。设备（新电脑的 Agent、人）在选错工具之前先跑这一条即可。
真正的执行侧已有互拒：apply_update_package.py 拒整体包、解压整体包.bat 拒增量包——本脚本只是更早一步说清。

1028 起同时打印**包版本 / 本机版本 / 新旧关系**——「这个包能不能装」不再靠人记 r 号。

用法:
  python publish-pipeline/scripts/what_package.py <zip> [--json]
退出码: 0=整体迁移包 / 3=增量更新包 / 2=无法判定或文件不可读
"""
import json
import os
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from apply_update_package import (UpdateError, declared_versions, detect_package_kind,  # noqa: E402
                                  read_package_kind, version_of_package, ver_tuple)


def _json_from_zip(z, name):
    try:
        info = z.getinfo(name)
    except KeyError:
        return {}
    try:
        obj = json.loads(z.read(info).decode('utf-8-sig'))
    except (ValueError, UnicodeDecodeError):
        return {}
    return obj if isinstance(obj, dict) else {}


def _local_version():
    try:
        with open(os.path.join(HERE, '..', 'VERSION.json'), encoding='utf-8-sig') as f:
            return str(json.load(f).get('version') or '')
    except (OSError, ValueError):
        return ''


def _relation(pkg, local):
    a, b = ver_tuple(pkg), ver_tuple(local)
    if not a or not b:
        return 'unknown'
    if a > b:
        return 'newer'
    if a < b:
        return 'older'
    return 'same'


def main(argv):
    as_json = '--json' in argv
    args = [a for a in argv[1:] if not a.startswith('-')]
    if len(args) != 1:
        print('用法: python what_package.py <zip> [--json]')
        return 2
    path = os.path.abspath(args[0])
    if not os.path.isfile(path):
        print('找不到文件: %s' % path)
        return 2
    try:
        with zipfile.ZipFile(path) as z:
            kind = detect_package_kind(z)
            info = {'path': path, 'kind': kind, 'localVersion': _local_version()}
            if kind == 'incremental':
                meta = read_package_kind(z)
                dv = declared_versions(path)
                pkg_ver = dv['effective'] or str(meta.get('packageVersion') or version_of_package(path) or '')
                info.update({'packageVersion': pkg_ver,
                             'versionSources': {k: dv.get(k) for k in ('filename', 'manifest', 'kind')},
                             'basePayloadFingerprint': meta.get('basePayloadFingerprint'),
                             'gitHead': meta.get('gitHead'),
                             'relation': _relation(pkg_ver, info['localVersion'])})
            elif kind == 'full':
                prov = _json_from_zip(z, 'package-provenance.json')
                ver = _json_from_zip(z, 'publish-pipeline/VERSION.json')
                info.update({'packageVersion': prov.get('packageVersion') or '',
                             'repoVersion': prov.get('repoVersion') or ver.get('version') or '',
                             'gitHead': prov.get('gitHead'),
                             'basePayloadFingerprint': prov.get('basePayloadFingerprint')})
    except (zipfile.BadZipFile, UpdateError) as e:
        # P2 1029：包内含 ../ 等非法条目时 normalize_rel 会抛 UpdateError；此前直接 Traceback
        # exit 1，文档承诺的「2=无法判定」不成立。这里统一转成人话 + 2。
        print('不是有效/可信的包: %s (%s)' % (path, e))
        return 2
    except OSError as e:
        print('读包失败: %s (%s)' % (path, e))
        return 2

    if as_json:
        print(json.dumps(info, ensure_ascii=False))
        return 0 if kind == 'full' else (3 if kind == 'incremental' else 2)

    if kind == 'incremental':
        print('类型: 增量更新包（只给已部署过的工作空间打补丁；累计包，装最高版本即可）')
        print('包版本: %s' % (info.get('packageVersion') or '(无)'))
        print('本机版本: %s' % (info.get('localVersion') or '(读不到)'))
        rel = info.get('relation')
        if rel == 'older':
            print('⚠ 包比本机旧：默认会被 apply 拒绝（防静默降级）；确实要降级加 --force-old。')
        elif rel == 'same':
            print('包与本机同版本：可用来修复文件，但不会带来新内容。')
            # 1106：号是派生的，这句在派生化之后会误导——同号只说明这一号被复灌过，内容谁新要问 git 祖先关系。
            # 判据正本＝package_provenance.head_relation（与 migration_plan 同一条，两处不许各写一份）。
            try:
                import package_provenance
                ws = os.path.abspath(os.path.join(HERE, '..', '..'))
                rel, mine = package_provenance.head_relation(ws, info.get('gitHead'))
                ph = (info.get('gitHead') or '')[:9]
                if rel == 'head-is-ancestor':
                    print('⚠ 同号但包内 gitHead(%s) 比本机 HEAD(%s) 新 ⇒ 这包里有本机没有的件，别按「同版本」停手。'                          % (ph, mine[:9]))
                elif rel == 'other-is-ancestor':
                    print('ℹ 同号且包内 gitHead(%s) 是本机祖先 ⇒ 这份包比本机旧（这一号被复灌过，旧那份已被同名文件覆盖）。'                          % ph)
                elif rel == 'diverged':
                    print('⚠ 同号但本机与包分叉 ⇒ 各有对方没有的提交，先核对来源再动。')
                elif rel == 'same':
                    print('ℹ 号与 gitHead 都相同＝真正的同内容（拿来修复文件即可）。')
                else:
                    print('ℹ 方向判不出（本机无 .git 或那枚提交不在本仓）＝只能按号判，如实认。')
            except Exception as e:
                print('ℹ gitHead 比对跳过: %s' % str(e)[:60])
        elif rel == 'newer':
            print('包比本机新：可以应用。')
        else:
            print('⚠ 包版本或本机版本读不出：apply 默认拒绝（防静默降级），确认要装加 --force-unknown。')
        print('下一步: python publish-pipeline/scripts/migration_plan.py --packages "%s"' % os.path.dirname(path))
        print('        python publish-pipeline/scripts/migration_plan.py --packages "%s" --apply' % os.path.dirname(path))
        print('        （旧机器没有 migration_plan.py 时：python publish-pipeline/scripts/apply_update_package.py "%s"）' % path)
        print('不要: 用 解压整体包.bat 解它（会被拒收；新电脑请用 PublishCenter-V<N>.zip）')
        return 3
    if kind == 'full':
        print('类型: 整体迁移包（新电脑首次部署 / 整机迁移）')
        print('包版本: %s' % (info.get('packageVersion') or '(无)'))
        print('包内 VERSION: %s' % (info.get('repoVersion') or '(无)'))
        print('下一步: 用包内 解压整体包.bat（或 -File extract_full_package.ps1 -Zip "%s"）' % path)
        print('        受保护路径上目标机已有的企业名单/配置/登录态会保留，不会回滚对方内容')
        print('        ⚠ 解压器会拒绝用旧包盖比它新的工作空间（确实要降级才加 -AllowDowngrade）')
        print('不要: 用 apply_update_package.py 应用它（会被拒收；已部署机器只更新代码请用增量包）')
        return 0
    print('类型: 无法判定（既无 package-kind.json 也无 打包清单.txt）')
    print('这份包可能不是本管线产出的，别套用任一流程；先核对来源。')
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv))
