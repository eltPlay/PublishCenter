# -*- coding: utf-8 -*-
"""包类型判据回归：增量包与整体包必须互相拒收，且判定只认包内条目。

不接触真实包/工作空间：全部夹具在 TemporaryDirectory 里造，跑完自删。
用法: python -B -X utf8 publish-pipeline/scripts/test_package_kind.py
"""
import io
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import apply_update_package as A  # noqa: E402

PS1 = HERE / 'extract_full_package.ps1'
WHAT = HERE / 'what_package.py'


def make_zip(path, entries):
    with zipfile.ZipFile(path, 'w') as z:
        for name, data in entries.items():
            z.writestr(name, data)
    return str(path)


class PackageKind(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='pkg-kind-')
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()
        self.assertFalse(self.dir.exists(), 'fixture residue')

    def full_zip(self):
        return make_zip(self.dir / 'PublishCenter-V99.zip', {
            '打包清单.txt': 'WorkbuddyWorkSpace V99',
            'package_provenance.json': '{"kind":"full-migration"}',
            'publish-pipeline/index.js': '// full',
        })

    def update_zip(self, with_kind=True):
        entries = {
            'MANIFEST.txt': 'PublishCenter 增量更新包\n版本: 2099.12.31-r1\n文件数: 1\n',
            'publish-pipeline/index.js': '// patch',
        }
        if with_kind:
            entries['package-kind.json'] = '{"kind":"incremental-update"}'
        return make_zip(self.dir / 'PublishCenter-update-2099.12.31-r1.zip', entries)

    def test_detect_by_entries_not_filename(self):
        # 改名不能骗过判据：整体包改叫 update 仍是 full
        renamed = self.dir / 'PublishCenter-update-1.0.0.zip'
        renamed.write_bytes(Path(self.full_zip()).read_bytes())
        with zipfile.ZipFile(renamed) as z:
            self.assertEqual(A.detect_package_kind(z), 'full')
        with zipfile.ZipFile(self.update_zip()) as z:
            self.assertEqual(A.detect_package_kind(z), 'incremental')
        with zipfile.ZipFile(make_zip(self.dir / 'random.zip', {'a.txt': 'x'})) as z:
            self.assertEqual(A.detect_package_kind(z), 'unknown')

    def test_apply_refuses_full_package(self):
        (self.dir / 'publish-pipeline').mkdir(exist_ok=True)   # 预检先解析工作空间，判据在打开 zip 之后
        with self.assertRaises(A.UpdateError) as ctx:
            A.preflight_package(self.full_zip(), workspace=str(self.dir), check_service=False)
        self.assertIn('整体迁移包', str(ctx.exception))
        self.assertIn('解压整体包', str(ctx.exception))

    def test_extractor_refuses_update_package(self):
        target = self.dir / 'target'
        target.mkdir()
        r = subprocess.run(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(PS1),
                            '-Zip', self.update_zip(), '-Root', str(target), '-DryRun'],
                           capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=180)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn('INCREMENTAL UPDATE', r.stdout)
        self.assertIn('apply_update_package.py', r.stdout)
        self.assertEqual(list(target.iterdir()), [], 'refusal must write nothing')

    def test_extractor_still_accepts_full_shape(self):
        target = self.dir / 'target2'
        target.mkdir()
        r = subprocess.run(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(PS1),
                            '-Zip', self.full_zip(), '-Root', str(target), '-DryRun'],
                           capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=180)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn('INCREMENTAL', r.stdout)

    def test_wsroot_payload_lands_at_workspace_root(self):
        """_wsroot_/恢复环境.bat 必须落到 <工作空间根>/，而不是 publish-pipeline/ 里（1028 新语义）。"""
        CRLF = chr(13) + chr(10)
        ws = self.dir / 'ws'
        pipe = ws / 'publish-pipeline'
        pipe.mkdir(parents=True)
        (pipe / 'config.json').write_text('{}', encoding='utf-8')
        (pipe / 'VERSION.json').write_text('{"version":"2099.12.31-r1"}', encoding='utf-8')
        bat = ws / '恢复环境.bat'
        bat.write_bytes(('@echo off' + CRLF + 'REM old' + CRLF).encode('utf-8'))
        payload = {
            'index.js': ('// new index' + chr(10)).encode('utf-8'),
            '_wsroot_/恢复环境.bat': ('@echo off' + CRLF + 'REM new' + CRLF).encode('utf-8'),
        }
        import hashlib
        import make_update_package as M
        lines = M.build_manifest_lines('2099.12.31-r1', '2026-10-28 00:00:00', 'fixture',
                                       [(k, len(v), hashlib.sha256(v).hexdigest()) for k, v in payload.items()])
        zip_path = self.dir / 'PublishCenter-update-2099.12.31-r1.zip'
        with zipfile.ZipFile(zip_path, 'w') as z:
            for k, v in payload.items():
                z.writestr(k, v)
            z.writestr('MANIFEST.txt', chr(10).join(lines).encode('utf-8'))
        plan = A.preflight_package(str(zip_path), workspace=str(ws), check_service=False)
        staging = self.dir / 'staging'
        A.extract_verified(str(zip_path), plan, str(staging))
        bdir, _files = A.backup_targets(plan, plan['pipeline_root'])   # 真实顺序：先备份再写盘
        A.write_staged(plan, staging, plan['pipeline_root'])
        A.verify_written(plan, plan['pipeline_root'])
        self.assertIn('REM new', bat.read_text(encoding='utf-8'))
        self.assertFalse((pipe / '_wsroot_').exists(), 'wsroot 前缀不得在工作空间里生成目录')
        self.assertFalse((pipe / '恢复环境.bat').exists(), '不得落进 publish-pipeline/')
        A.rollback_from_backup(bdir, str(ws))
        self.assertIn('REM old', bat.read_text(encoding='utf-8'))

    def test_what_package_exit_codes(self):
        def run(zip_path):
            return subprocess.run([sys.executable, '-B', '-X', 'utf8', str(WHAT), zip_path],
                                  capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=120)
        full = run(self.full_zip())
        self.assertEqual(full.returncode, 0, full.stdout + full.stderr)
        self.assertIn('整体迁移包', full.stdout)
        upd = run(self.update_zip())
        self.assertEqual(upd.returncode, 3, upd.stdout + upd.stderr)
        self.assertIn('增量更新包', upd.stdout)
        unknown = run(make_zip(self.dir / 'x.zip', {'a.txt': 'x'}))
        self.assertEqual(unknown.returncode, 2)
        self.assertEqual(run(str(self.dir / 'missing.zip')).returncode, 2)

    def test_wsroot_cannot_bypass_protected_paths(self):
        ws = self.dir / 'ws-bypass'
        pipe = ws / 'publish-pipeline'
        pipe.mkdir(parents=True)
        (pipe / 'config.json').write_text('{}', encoding='utf-8')
        (pipe / 'VERSION.json').write_text('{"version":"2099.12.31-r1"}', encoding='utf-8')
        import hashlib
        import make_update_package as M
        for rel in ('_wsroot_/publish-pipeline/profiles/x/Cookies',
                    '_wsroot_/cookies.json'):
            payload = {'index.js': b'// ok\n', rel: b'evil\n'}
            lines = M.build_manifest_lines('2099.12.31-r1', 'fixture', 'fixture',
                                           [(k, len(v), hashlib.sha256(v).hexdigest())
                                            for k, v in payload.items()])
            zpath = self.dir / ('bypass-%d.zip' % len(list(self.dir.glob('bypass-*.zip'))))
            with zipfile.ZipFile(zpath, 'w') as z:
                for k, v in payload.items():
                    z.writestr(k, v)
                z.writestr('MANIFEST.txt', '\n'.join(lines))
            before = sorted(p.name for p in ws.rglob('*'))
            with self.assertRaises(A.UpdateError) as ctx:
                A.preflight_package(str(zpath), workspace=str(ws), check_service=False)
            self.assertIn('受保护', str(ctx.exception))
            self.assertEqual(before, sorted(p.name for p in ws.rglob('*')), '拒绝后目标发生了变化')

    def test_extractor_rejects_downgrade(self):
        pkg = make_zip(self.dir / 'PublishCenter-V98.zip', {
            '打包清单.txt': 'WorkbuddyWorkSpace V98',
            'package_provenance.json': '{"packageVersion":"V98"}',
            'publish-pipeline/VERSION.json': '{"version":"2026.10.28-r8"}',
            'publish-pipeline/index.js': '// old',
        })
        target = self.dir / 'target-newer'
        (target / 'publish-pipeline').mkdir(parents=True)
        (target / 'publish-pipeline' / 'VERSION.json').write_text(
            '{"version":"2026.10.28-r9"}', encoding='utf-8')
        r = subprocess.run(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(PS1),
                            '-Zip', pkg, '-Root', str(target), '-DryRun'],
                           capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=180)
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertIn('NEWER', r.stdout)
        self.assertIn('2026.10.28-r9', r.stdout)
        self.assertFalse((target / 'publish-pipeline' / 'index.js').exists(), '拒绝降级却写了文件')
        r2 = subprocess.run(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(PS1),
                             '-Zip', pkg, '-Root', str(target), '-DryRun', '-AllowDowngrade'],
                            capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=180)
        self.assertEqual(r2.returncode, 0, r2.stdout + r2.stderr)
        self.assertIn('AllowDowngrade', r2.stdout)


if __name__ == '__main__':
    unittest.main(verbosity=2)
