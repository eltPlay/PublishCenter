# -*- coding: utf-8 -*-
"""1112 regression for make_full_package.py --clean-base.

Proves, in a throwaway git repo:
  * dirty tracked files are packed from HEAD, not from the working tree;
  * untracked files never enter the package;
  * a clean tree produces no substitutions (the gate can go green);
  * a permanently-"clean" fake implementation is caught (can it go red?).
"""
import io
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import make_full_package as M  # noqa: E402


def git(ws, *args):
    return subprocess.run(['git', '-c', 'core.quotePath=false'] + list(args),
                          cwd=ws, capture_output=True, timeout=60)


class CleanBaseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ws = self.tmp.name
        git(self.ws, 'init', '-q', '-b', 'main')
        os.makedirs(os.path.join(self.ws, 'dir'), exist_ok=True)
        with open(os.path.join(self.ws, 'a.txt'), 'wb') as f:
            f.write(b'HEAD-v1\n')
        with open(os.path.join(self.ws, 'dir', 'zh.txt'), 'wb') as f:
            f.write('中文HEAD\n'.encode('utf-8'))
        git(self.ws, 'add', '-A')
        git(self.ws, '-c', 'user.name=fixture', '-c', 'user.email=f@x',
            'commit', '-q', '-m', 'baseline')

    def tearDown(self):
        self.tmp.cleanup()

    def _dirty(self):
        with open(os.path.join(self.ws, 'a.txt'), 'wb') as f:
            f.write(b'DIRTY-uncommitted\n')
        with open(os.path.join(self.ws, 'dir', 'zh.txt'), 'wb') as f:
            f.write('中文脏改\n'.encode('utf-8'))
        with open(os.path.join(self.ws, 'untracked.txt'), 'wb') as f:
            f.write(b'NEVER-COMMITTED\n')

    def test_dirty_tracked_files_come_from_HEAD(self):
        self._dirty()
        subs, excl, info = M.clean_base_plan(
            ['a.txt', 'dir/zh.txt', 'untracked.txt'], ws=self.ws)
        self.assertEqual(subs['a.txt'], b'HEAD-v1\n')
        self.assertEqual(subs['dir/zh.txt'], '中文HEAD\n'.encode('utf-8'))
        self.assertEqual(excl, {'untracked.txt'})
        self.assertTrue(info['baseCommit'])
        self.assertEqual(info['substitutionsFailed'], [])
        self.assertIn('a.txt', info['substitutedFiles'])

    def test_package_bytes_are_HEAD(self):
        self._dirty()
        subs, excl, _info = M.clean_base_plan(
            ['a.txt', 'dir/zh.txt', 'untracked.txt'], ws=self.ws)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as z:
            written, _vanished, _overrides = M.write_payload(
                z, ['a.txt', 'dir/zh.txt', 'untracked.txt'], [],
                False, subs, excl)
            names = z.namelist()
        self.assertNotIn('untracked.txt', names)
        with zipfile.ZipFile(buf, 'r') as z:
            self.assertEqual(z.read('a.txt'), b'HEAD-v1\n')
            self.assertEqual(z.read('dir/zh.txt'), '中文HEAD\n'.encode('utf-8'))
        self.assertEqual(len(written), 2)

    def test_clean_tree_needs_no_substitutions(self):
        subs, excl, info = M.clean_base_plan(['a.txt', 'dir/zh.txt'], ws=self.ws)
        self.assertEqual(subs, {})
        self.assertEqual(excl, set())
        self.assertEqual(info['substitutionsFailed'], [])

    def test_mutation_a_gate_that_never_substitutes_is_detected(self):
        """If the implementation silently read the working tree, these assertions must fail."""
        self._dirty()
        fake_subs = {}          # mutation: clean_base_plan gutted to a no-op
        fake_excl = set()
        caught = False
        try:
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, 'w') as z:
                M.write_payload(z, ['a.txt', 'dir/zh.txt', 'untracked.txt'], [],
                                False, fake_subs, fake_excl)
            with zipfile.ZipFile(buf, 'r') as z:
                self.assertEqual(z.read('a.txt'), b'HEAD-v1\n',
                                 'mutant packed the dirty working-tree bytes')
                self.assertNotIn('untracked.txt', z.namelist(),
                                 'mutant packed an untracked file')
        except (AssertionError, KeyError, OSError):
            caught = True
        self.assertTrue(caught, 'the assertions did not catch a gutted clean-base gate')


if __name__ == '__main__':
    unittest.main(verbosity=2)
