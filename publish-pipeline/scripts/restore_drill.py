#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""restore_drill.py —— 更新包/整体包的只读恢复演练（1023 第二轮 P0）。

用法：
  python scripts/restore_drill.py --update <zip> [--workspace <dir>] [--keep]
  python scripts/restore_drill.py --latest-update [--workspace <dir>]
  python scripts/restore_drill.py --full <zip> [--extract-all] [--keep]
  python scripts/restore_drill.py --latest-full [--keep]
  python scripts/restore_drill.py --selftest

更新包演练：复用 apply_update_package.preflight_package（同一份 MANIFEST 解析与 hash 校验），
解到系统 TEMP 的独立目录，跑与 apply 相同的语法/结构检查，然后删除；--keep 保留供人工查看。
整体包演练：CRC、中文 UTF-8 标志、关键条目、禁止前缀、恢复指引与安全解压引导件；默认只解关键件
到 TEMP（不写工作空间），--extract-all 才解全包（2GB 级，耗时与磁盘另计）。

不写工作空间、不启动服务、不修改任何包。退出码 0=演练通过，1=失败，2=用法/找不到包。
"""
import os
import sys
import json
import stat
import re
import shutil
import tempfile
import zipfile

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import apply_update_package as apply  # noqa: E402


def fail(message):
    print('❌ ' + message)
    raise SystemExit(1)


def latest_update(workspace):
    # 1029 E12：复用 apply 的版本选择（三来源取最小 + 按版本而非 mtime），与正式应用同判据。
    p = apply.latest_package(workspace)
    if not p:
        raise apply.UpdateError('没有找到更新包：%s' % os.path.join(workspace, '发布更新包'))
    return p


def latest_full(workspace):
    pkg_dir = os.path.join(workspace, '导出整体包')
    cands = []
    if os.path.isdir(pkg_dir):
        for name in os.listdir(pkg_dir):
            if name.startswith('PublishCenter-V') and name.endswith('.zip'):
                cands.append(os.path.join(pkg_dir, name))
    if not cands:
        raise apply.UpdateError('没有找到整体包：%s' % pkg_dir)
    # 1029 E12：按 V 号取最高，mtime 只作同号 tie-break。
    def _key(p):
        m = re.search(r'-V(\d+)\.zip$', os.path.basename(p), re.I)
        return (int(m.group(1)) if m else -1, os.path.getmtime(p))
    return max(cands, key=_key)


def _tempdir(prefix):
    return tempfile.mkdtemp(prefix=prefix)


def drill_update(zpath, workspace=None, keep=False):
    ws, _pipeline = apply.resolve_workspace(workspace)
    plan = apply.preflight_package(zpath, workspace=ws, force=True, check_service=False, explicit=True,
                                   origin='restore-drill')
    staging = _tempdir('pc-restore-update-')
    try:
        result = apply.extract_verified(zpath, plan, staging)
        apply.check_payload_syntax(staging, ws)
        required = ('index.js', 'auth-manager/server.js', 'config.json', 'VERSION.json')
        missing = [r for r in required if not os.path.isfile(os.path.join(staging, r.replace('/', os.sep)))]
        if missing:
            fail('更新包缺少关键文件：' + ', '.join(missing))
        with open(os.path.join(staging, 'VERSION.json'), encoding='utf-8-sig') as f:
            in_pkg = json.load(f).get('version')
        if in_pkg and plan.get('version') and in_pkg != plan['version']:
            fail('包内 VERSION.json=%s 与 MANIFEST 版本 %s 不一致' % (in_pkg, plan['version']))
        print('✅ 更新包恢复演练通过')
        print('   版本=%s 文件=%d 字节=%d 解包=%d' % (
            plan.get('version') or '(无)', plan.get('file_count'), plan.get('total_bytes'), result.get('extracted')))
        if keep:
            print('   保留目录=' + staging)
            staging = None
    finally:
        if staging and os.path.isdir(staging):
            shutil.rmtree(staging, ignore_errors=True)


def _zip_entry_ok(info):
    name = info.filename.replace('\\', '/')
    if name.startswith('/') or apply.RE_DRIVE.match(name):
        return False
    if any(part == '..' for part in name.split('/')):
        return False
    mode = (info.external_attr >> 16) & 0xFFFF
    if mode and stat.S_ISLNK(mode):
        return False
    return True


def drill_full(zpath, keys=None, forbidden=None, extract_all=False, keep=False):
    import verify_full_package as full
    keys = list(keys if keys is not None else full.KEYS)
    forbidden = list(forbidden if forbidden is not None else full.FORBIDDEN)
    if not os.path.isfile(zpath):
        raise apply.UpdateError('找不到整体包: %s' % zpath)
    with zipfile.ZipFile(zpath) as z:
        infos = z.infolist()
        names = [i.filename for i in infos]
        nameset = set(names)
        bad_entries = [i.filename for i in infos if not _zip_entry_ok(i)]
        if bad_entries:
            fail('整体包含非法/符号链接条目：' + ', '.join(bad_entries[:5]))
        broken = z.testzip()
        if broken is not None:
            fail('整体包 CRC 校验失败：' + str(broken))
        non_ascii = [n for n in names if not all(ord(c) < 128 for c in n)]
        bad_utf8 = [n for n in non_ascii if not (z.getinfo(n).flag_bits & 0x800)]
        if bad_utf8:
            fail('中文条目缺 UTF-8 标志：' + ', '.join(bad_utf8[:5]))
        missing = [k for k in keys if k not in nameset]
        if missing:
            fail('整体包缺少关键条目：' + ', '.join(missing[:8]))
        leaked = []
        for prefix in forbidden:
            hit = [n for n in names if n.startswith(prefix)]
            if hit:
                leaked.append((prefix, hit[:3]))
        if leaked:
            fail('整体包混入运行状态/凭据：' + '; '.join('%s(%d)' % (p, len(h)) for p, h in leaked))
        root_ps1 = z.read(full.BOOTSTRAP_PS1_NAME) if full.BOOTSTRAP_PS1_NAME in nameset else b''
        if not root_ps1.startswith(b'\xef\xbb\xbf'):
            fail('包根安全解压引导件缺失或没有 UTF-8 BOM')
        guide = z.read('恢复指引.txt').decode('utf-8', 'replace') if '恢复指引.txt' in nameset else ''
        for marker in ('安全解压', full.BOOTSTRAP_PS1_NAME, full.BOOTSTRAP_BAT_NAME):
            if marker not in guide:
                fail('恢复指引缺少：' + marker)
        staging = _tempdir('pc-restore-full-')
        try:
            extract_keys = [k for k in keys if not k.endswith('/')]
            if extract_all:
                for info in infos:
                    if info.is_dir():
                        continue
                    rel = apply.normalize_rel(info.filename)
                    target = os.path.join(staging, rel.replace('/', os.sep))
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    with z.open(info) as src, open(target, 'wb') as out:
                        shutil.copyfileobj(src, out)
            else:
                for key in extract_keys:
                    if key not in nameset:
                        continue
                    info = z.getinfo(key)
                    target = os.path.join(staging, key.replace('/', os.sep))
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    with z.open(info) as src, open(target, 'wb') as out:
                        shutil.copyfileobj(src, out)
                    if info.file_size <= 0:
                        fail('关键条目为空：' + key)
            index = os.path.join(staging, 'publish-pipeline', 'index.js')
            if os.path.isfile(index):
                apply.check_payload_syntax(os.path.join(staging, 'publish-pipeline'),
                                           os.path.dirname(os.path.dirname(staging)))
            print('✅ 整体包恢复演练通过')
            print('   包=%s 条目=%d 大小=%.1f MB 关键件=%d 模式=%s' % (
                os.path.basename(zpath), len(names), os.path.getsize(zpath) / 1048576,
                len(extract_keys), '全量解包' if extract_all else '关键件解包'))
            if keep:
                print('   保留目录=' + staging)
                staging = None
        finally:
            if staging and os.path.isdir(staging):
                shutil.rmtree(staging, ignore_errors=True)


def selftest():
    tmp = _tempdir('pc-restore-selftest-')
    passed = 0
    try:
        ws = os.path.join(tmp, 'ws')
        os.makedirs(os.path.join(ws, 'publish-pipeline'))
        for name, value in (('config.json', {}), ('VERSION.json', {'version': '2026.10.23-r8'})):
            with open(os.path.join(ws, 'publish-pipeline', name), 'w', encoding='utf-8') as f:
                json.dump(value, f)
        files = {
            'index.js': b'console.log(1);\n',
            'auth-manager/server.js': b'console.log(2);\n',
            'config.json': b'{}\n',
            'VERSION.json': b'{"version":"2026.10.23-r8"}\n',
        }
        manifest = ['PublishCenter 增量更新包', '版本: 2026.10.23-r8', '打包时间: fixture', '变更: fixture',
                    '文件数: %d' % len(files), '-' * 60]
        for rel, data in files.items():
            manifest.append('%s  %d bytes  sha256=%s' % (rel, len(data), apply.sha256_bytes(data)))
        manifest.append('-' * 60)
        zpath = os.path.join(tmp, 'PublishCenter-update-2026.10.23-r8.zip')
        with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED) as z:
            for rel, data in files.items():
                z.writestr(rel, data)
            z.writestr('MANIFEST.txt', '\n'.join(manifest))
        drill_update(zpath, ws)
        passed += 1

        bad = os.path.join(tmp, 'PublishCenter-update-2026.10.23-r9.zip')
        with zipfile.ZipFile(bad, 'w', zipfile.ZIP_DEFLATED) as z:
            for rel, data in files.items():
                z.writestr(rel, data)
            z.writestr('MANIFEST.txt', '\n'.join(manifest).replace('sha256=', 'sha256=0'))
        try:
            apply.preflight_package(bad, workspace=ws, force=True, check_service=False, explicit=True)
            print('FAIL 篡改 hash 的更新包未被预检拦截')
        except apply.UpdateError:
            passed += 1

        fake_keys = ['AGENTS.md', 'runtime/node/node.exe', 'publish-pipeline/index.js',
                     'publish-pipeline/config.json', '恢复指引.txt', full_ps1_name()]
        fpath = os.path.join(tmp, 'PublishCenter-V999.zip')
        with zipfile.ZipFile(fpath, 'w', zipfile.ZIP_DEFLATED) as z:
            z.writestr('AGENTS.md', 'fixture\n')
            z.writestr('runtime/node/node.exe', b'fixture-binary')
            z.writestr('publish-pipeline/index.js', b'console.log(3);\n')
            z.writestr('publish-pipeline/config.json', b'{}\n')
            z.writestr('恢复指引.txt', ('安全解压 %s %s' % (full_ps1_name(), '解压整体包.bat')).encode('utf-8'))
            z.writestr(full_ps1_name(), b'\xef\xbb\xbffake')
            z.writestr('解压整体包.bat', b'@echo off\r\n')
        drill_full(fpath, keys=fake_keys, forbidden=[], extract_all=False)
        passed += 1
        missing = os.path.join(tmp, 'PublishCenter-V998.zip')
        with zipfile.ZipFile(missing, 'w', zipfile.ZIP_DEFLATED) as z:
            for name in fake_keys:
                if name != 'AGENTS.md':
                    z.writestr(name, b'x')
        missing_ok = False
        try:
            drill_full(missing, keys=fake_keys, forbidden=[], extract_all=False)
        except SystemExit as e:
            missing_ok = e.code == 1
        if missing_ok:
            passed += 1
        else:
            print('FAIL 缺关键条目的整体包未被拦截')
        print('restore-drill selftest: %d/4 ok' % passed)
        return 0 if passed == 4 else 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def full_ps1_name():
    return 'extract_full_package.ps1'


def usage():
    print(__doc__)
    return 2


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if '--selftest' in argv:
        return selftest()
    if not argv:
        return usage()
    keep = '--keep' in argv
    extract_all = '--extract-all' in argv
    workspace = None
    for i, arg in enumerate(argv):
        if arg == '--workspace' and i + 1 < len(argv):
            workspace = argv[i + 1]
    try:
        ws = apply.resolve_workspace(workspace)[0] if workspace else apply.default_workspace()
        if '--latest-update' in argv:
            drill_update(latest_update(ws), ws, keep=keep)
            return 0
        if '--latest-full' in argv:
            drill_full(latest_full(ws), extract_all=extract_all, keep=keep)
            return 0
        if '--update' in argv:
            i = argv.index('--update')
            if i + 1 >= len(argv):
                return usage()
            drill_update(argv[i + 1], ws, keep=keep)
            return 0
        if '--full' in argv:
            i = argv.index('--full')
            if i + 1 >= len(argv):
                return usage()
            drill_full(argv[i + 1], extract_all=extract_all, keep=keep)
            return 0
        return usage()
    except apply.UpdateError as e:
        print('❌ ' + str(e))
        return 1


if __name__ == '__main__':
    sys.exit(main())
