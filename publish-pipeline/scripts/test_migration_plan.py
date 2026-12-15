# -*- coding: utf-8 -*-
"""migration_plan.py 回归：版本比较、只选最高版本、底座指纹复用/拒绝、交接清单。

全部在 TemporaryDirectory 里造夹具，不碰真实工作空间/真实包。
用法: runtime\\python\\python.exe -X utf8 publish-pipeline\\scripts\\test_migration_plan.py
"""
import json
import os
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import migration_plan as MP  # noqa: E402
import package_provenance as PP  # noqa: E402


def _manifest(version, files):
    lines = ['PublishCenter 增量更新包', '版本: %s' % version,
             '打包时间: fixture', '变更: fixture', '文件数: %d' % len(files),
             '-' * 60]
    import hashlib
    for rel, data in files.items():
        lines.append('%s  %d bytes  sha256=%s' % (rel, len(data), hashlib.sha256(data).hexdigest()))
    lines += ['-' * 60, '目标机更新: fixture']
    return '\n'.join(lines)


def make_update(path, version, base=None):
    files = {
        'index.js': b'// update\n',
        'VERSION.json': json.dumps({'version': version}).encode('utf-8'),
    }
    kind = {'schema': 2, 'kind': 'incremental-update', 'packageVersion': version,
            'basePayloadFingerprint': base}
    files['package-kind.json'] = json.dumps(kind, ensure_ascii=False).encode('utf-8')
    with zipfile.ZipFile(path, 'w') as z:
        for rel, data in files.items():
            z.writestr(rel, data)
        z.writestr('MANIFEST.txt', _manifest(version, files))
    return str(path)


def make_full(path, package_version, base_fp, repo_version):
    prov = {'schema': 1, 'packageVersion': package_version,
            'basePayloadFingerprint': base_fp, 'repoVersion': repo_version,
            'gitHead': 'a' * 40}
    with zipfile.ZipFile(path, 'w') as z:
        z.writestr('打包清单.txt', 'WorkbuddyWorkSpace %s' % package_version)
        z.writestr('package-provenance.json', json.dumps(prov))
        z.writestr('publish-pipeline/VERSION.json',
                   json.dumps({'version': repo_version}))
    return str(path)


class MigrationPlanTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='mig-plan-')
        self.root = Path(self.tmp.name)
        self.ws = self.root / 'ws'
        (self.ws / 'publish-pipeline').mkdir(parents=True)
        (self.ws / 'publish-pipeline' / 'VERSION.json').write_text(
            '{"version":"2026.10.28-r10"}', encoding='utf-8')
        (self.ws / 'publish-pipeline' / 'config.json').write_text('{}', encoding='utf-8')
        self.pkgs = self.root / 'pkgs'
        self.pkgs.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def test_unknown_version_package_is_not_treated_as_up_to_date(self):
        # 1029 E3：版本读不出的包以前被当成「不比本机新」→ up-to-date；必须单列并给 review-unknown。
        make_update(self.pkgs / 'PublishCenter-update-noversion.zip', 'not-a-version')
        plan = MP.target_plan(str(self.ws), str(self.pkgs))
        self.assertEqual(plan['action'], 'review-unknown')
        self.assertEqual(len(plan['unknownVersions']), 1)
        self.assertTrue(any('读不出版本' in w for w in plan['warnings']))

    def test_target_picks_highest_newer_only(self):
        make_update(self.pkgs / 'PublishCenter-update-2026.10.28-r9.zip', '2026.10.28-r9')
        make_update(self.pkgs / 'PublishCenter-update-2026.10.28-r11.zip', '2026.10.28-r11')
        make_update(self.pkgs / 'PublishCenter-update-2026.10.28-r12.zip', '2026.10.28-r12')
        plan = MP.target_plan(str(self.ws), str(self.pkgs))
        self.assertEqual(plan['action'], 'apply')
        self.assertEqual(plan['selected']['version'], '2026.10.28-r12')
        self.assertEqual(plan['newerCount'], 2)
        self.assertTrue(any('只装最高版本' in w for w in plan['warnings']))

    def test_target_up_to_date(self):
        make_update(self.pkgs / 'PublishCenter-update-2026.10.28-r9.zip', '2026.10.28-r9')
        plan = MP.target_plan(str(self.ws), str(self.pkgs))
        self.assertEqual(plan['action'], 'up-to-date')
        self.assertIsNone(plan['selected'])

    def test_source_reuses_matching_base_and_builds_update(self):
        base, _n = PP.anchor(str(self.ws))
        full = make_full(self.root / 'PublishCenter-V36.zip', 'V36', base, '2026.10.28-r1')
        plan = MP.source_plan(str(self.ws), [str(self.root)], str(self.pkgs))
        self.assertFalse(plan['fullNeeded'])
        self.assertTrue(plan['updateNeeded'])
        self.assertEqual(plan['recommended'], 'update')
        self.assertEqual(os.path.basename(plan['reusableFull']['path']), os.path.basename(full))

    def test_source_requires_full_when_base_changed(self):
        make_full(self.root / 'PublishCenter-V36.zip', 'V36', 'deadbeef' * 4, '2026.10.28-r1')
        plan = MP.source_plan(str(self.ws), [str(self.root)], str(self.pkgs))
        self.assertTrue(plan['fullNeeded'])
        self.assertEqual(plan['recommended'], 'full')

    def test_write_handoff(self):
        base, _n = PP.anchor(str(self.ws))
        make_full(self.root / 'PublishCenter-V36.zip', 'V36', base, '2026.10.28-r1')
        make_update(self.pkgs / 'PublishCenter-update-2026.10.28-r9.zip', '2026.10.28-r9', base)
        out = self.root / 'stage'
        mirror = out / 'asset-mirror'
        (mirror / '企业配图' / '示例企业D').mkdir(parents=True)
        path, data = MP.write_handoff(str(out), str(self.ws), [str(self.root)], str(self.pkgs),
                                       asset_mirror=str(mirror))
        self.assertTrue(os.path.isfile(path))
        self.assertEqual(data['fullPackage']['packageVersion'], 'V36')
        self.assertEqual(data['latestUpdate']['version'], '2026.10.28-r9')
        self.assertEqual(data['recommended'], 'update')
        self.assertEqual(data['assetMirror']['enterpriseDirs'], ['示例企业D'])
        self.assertIn('newMachine', data['steps'])
        self.assertEqual(len(data['fullPackage']['sha256']), 64)
        # 1112: freshness, report-only stale packages, per-enterprise image counts
        self.assertIn('cleanBase', data['fullPackage'])
        self.assertIn('mediaFreshness', data)
        self.assertIn(data['mediaFreshness']['status'], ('ok', 'behind', 'unknown'))
        self.assertEqual(data['obsoletePackages']['policy'], 'report-only')
        self.assertIn('dirs', data['assetMirror'])
        self.assertIn('示例企业D', data['assetMirror']['dirs'])
        self.assertIn('onPlug', data['steps'])
        # 1102：新机先落地再解压、且是纯消费者（不建暂存位）——两条都要能被机器读到，
        # 只写在文档里等于没写（批量执行时默认会被跳过）。
        self.assertEqual(data['machineRole'], 'consumer')
        self.assertEqual(data['copyFirst']['landingDir'], 'D:/迁移落地')
        nm = ' | '.join(data['steps']['newMachine'])
        self.assertIn('本机副本', nm)
        self.assertIn('暂存位', nm)
        self.assertIn('usb_full_refresh.ps1', nm)

    def test_handoff_marks_stale_medium(self):
        base, _n = PP.anchor(str(self.ws))
        make_full(self.root / 'PublishCenter-V36.zip', 'V36', base, '2026.10.28-r1')
        make_update(self.pkgs / 'PublishCenter-update-2026.10.28-r9.zip', '2026.10.28-r9', base)
        out = self.root / 'stage-stale'
        _path, data = MP.write_handoff(str(out), str(self.ws), [str(self.root)], str(self.pkgs),
                                       freshness_override={'status': 'behind', 'commitsBehind': 156})
        self.assertEqual(data['mediaFreshness']['status'], 'behind')
        self.assertTrue(any('交接介质落后本机 156 笔提交' in w for w in data['warnings']))
        self.assertTrue(any('resolve_handoff_media.py' in s for s in data['steps']['onPlug']))
        em = ' | '.join(data['steps']['existingMachine'])
        self.assertIn('--strict-base', em)
        self.assertIn('装后复验', em)
        nm = ' | '.join(data['steps']['newMachine'])
        self.assertIn('mediaFreshness', nm)
        self.assertIn('装后复验', nm)

    def test_handoff_fresh_medium_has_no_stale_warning(self):
        base, _n = PP.anchor(str(self.ws))
        make_full(self.root / 'PublishCenter-V36.zip', 'V36', base, '2026.10.28-r1')
        make_update(self.pkgs / 'PublishCenter-update-2026.10.28-r9.zip', '2026.10.28-r9', base)
        out = self.root / 'stage-fresh'
        _path, data = MP.write_handoff(str(out), str(self.ws), [str(self.root)], str(self.pkgs),
                                       freshness_override={'status': 'ok', 'commitsBehind': 0})
        self.assertFalse(any('交接介质落后本机' in w for w in data['warnings']))
        self.assertFalse(any('新鲜度读不出' in w for w in data['warnings']))

    def test_obsolete_packages_are_report_only(self):
        out = self.root / 'obs'
        (out / '发布更新包').mkdir(parents=True, exist_ok=True)
        for name in ['PublishCenter-V40.zip', 'PublishCenter-V42.zip']:
            (out / name).write_bytes(b'x')
        for name in ['PublishCenter-update-2026.10.28-r23.zip',
                     'PublishCenter-update-2026.11.06-r57.zip']:
            (out / '发布更新包' / name).write_bytes(b'x')
        items = MP.obsolete_packages(str(out), {'PublishCenter-V42.zip',
                                                'PublishCenter-update-2026.11.06-r57.zip'})
        self.assertEqual([x['file'] for x in items],
                         ['PublishCenter-V40.zip', '发布更新包/PublishCenter-update-2026.10.28-r23.zip'])

    def test_cli_json_exit_zero(self):
        make_update(self.pkgs / 'PublishCenter-update-2026.10.28-r11.zip', '2026.10.28-r11')
        import subprocess
        p = subprocess.run([sys.executable, '-B', '-X', 'utf8', str(HERE / 'migration_plan.py'),
                            '--workspace', str(self.ws), '--packages', str(self.pkgs), '--json'],
                           capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=120)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        obj = json.loads(p.stdout.strip().splitlines()[-1])
        self.assertEqual(obj['action'], 'apply')


if __name__ == '__main__':
    unittest.main(verbosity=2)
