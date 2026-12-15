# -*- coding: utf-8 -*-
"""
test_apply_local_edits.py —— apply 侧「本机未提交改动」自检回归（1109）

背景：1109 示例企业D客户机被更新包回退了本地热修。出包侧那道门（check_customer_baseline_drift.py）
只能看见「已经提交」的领先改动；**还没提交**的改动永远不会进任何 bundle，出包侧根本看不见。
apply 以前把它们静默拷进 _update-backup 就算了，没人知道要去看。
本用例锁住 local_edit_overlaps 的三条判据：
  1) 未提交且会被覆盖 → 命中
  2) 已提交（工作区干净）→ 不命中（那种归出包侧管）
  3) 本次被 skip（热修覆盖优先）→ 不命中（它根本不会被覆盖）
  4) 工作空间不是 git 仓库 → 返回空表（不能因为查不了 git 就阻断 apply）

用法：runtime\\python\\python.exe publish-pipeline\\scripts\\test_apply_local_edits.py
"""
import io
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import apply_update_package as aup      # noqa: E402

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass


def _git(ws, *args):
    return subprocess.run(['git', '-C', ws] + list(args),
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT)


def _write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with io.open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)


class LocalEditOverlapTest(unittest.TestCase):
    def setUp(self):
        self.ws = tempfile.mkdtemp(prefix='apply-local-edit-')
        self.pp = os.path.join(self.ws, 'publish-pipeline')
        self.touched = os.path.join(self.pp, 'scripts', 'touched.js')
        self.clean = os.path.join(self.pp, 'scripts', 'clean.js')
        _write(self.touched, '// v1\n')
        _write(self.clean, '// v1\n')
        r = _git(self.ws, 'init')
        self.assertEqual(r.returncode, 0, r.stdout.decode('utf-8', 'replace'))
        _git(self.ws, 'config', 'user.email', 'test@local')
        _git(self.ws, 'config', 'user.name', 'test')
        _git(self.ws, 'add', '-A')
        r = _git(self.ws, 'commit', '-m', 'init')
        self.assertEqual(r.returncode, 0, r.stdout.decode('utf-8', 'replace'))

    def tearDown(self):
        shutil.rmtree(self.ws, ignore_errors=True)

    def _plan(self, rels, skipped=()):
        return {'workspace': self.ws, 'pipeline_root': self.pp,
                'entries': [{'rel': r} for r in rels],
                'skipped': set(skipped)}

    def test_uncommitted_overwritten_file_is_flagged(self):
        _write(self.touched, '// v2 本机手改，还没提交\n')
        got = aup.local_edit_overlaps(self._plan(['scripts/touched.js', 'scripts/clean.js']), self.pp)
        self.assertEqual([x['wsRel'] for x in got], ['publish-pipeline/scripts/touched.js'])
        self.assertEqual(got[0]['rel'], 'scripts/touched.js')

    def test_committed_change_is_not_flagged(self):
        # 已提交 ⇒ 归出包侧那道门管，apply 不该在这里喊（否则每天都喊，喊多了就没人看）
        _write(self.touched, '// v2 已提交\n')
        _git(self.ws, 'add', '-A')
        _git(self.ws, 'commit', '-m', 'local fix')
        self.assertEqual(aup.local_edit_overlaps(
            self._plan(['scripts/touched.js', 'scripts/clean.js']), self.pp), [])

    def test_skipped_entry_is_not_flagged(self):
        _write(self.touched, '// v2 本机手改\n')
        got = aup.local_edit_overlaps(
            self._plan(['scripts/touched.js'], skipped={'scripts/touched.js'}), self.pp)
        self.assertEqual(got, [])

    def test_non_git_workspace_returns_empty(self):
        plain = tempfile.mkdtemp(prefix='apply-nogit-')
        try:
            _write(os.path.join(plain, 'publish-pipeline', 'scripts', 'x.js'), '// x\n')
            plan = {'workspace': plain, 'pipeline_root': os.path.join(plain, 'publish-pipeline'),
                    'entries': [{'rel': 'scripts/x.js'}], 'skipped': set()}
            self.assertEqual(aup.local_edit_overlaps(plan, plan['pipeline_root']), [])
        finally:
            shutil.rmtree(plain, ignore_errors=True)


if __name__ == '__main__':
    unittest.main(verbosity=2)
