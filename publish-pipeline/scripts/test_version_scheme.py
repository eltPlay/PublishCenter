# -*- coding: utf-8 -*-
"""1208 版本号改版回归：日期 + 全局递增序号。

覆盖：
  1. 新号单调递增、跨天不重置；
  2. 旧号 <YYYY.MM.DD>-r<N> 与新号混排比较正确（gen_release / apply_update_package / tidy 同一契约）；
  3. 同号重复打包被拒（release_pipeline.pick_version + make_update_package.version_gate）；
  4. 发版失败回退不影响序号（号只由已发布产物决定）；
  5. 迁移映射表自洽（migrationBaseSeq > 表内最大值；首个新号恒大于任何旧号）。

直接跑：runtime\\python\\python.exe publish-pipeline\\scripts\\test_version_scheme.py
"""
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import gen_release as G          # noqa: E402
import apply_update_package as A  # noqa: E402
import tidy_workspace as T       # noqa: E402
import make_update_package as M  # noqa: E402
import release_pipeline as R     # noqa: E402

WS = os.path.dirname(os.path.dirname(HERE))   # 工作空间根


def _write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with io.open(path, 'w', encoding='utf-8') as f:
        f.write(text)


def _fake_repo(root, version=None):
    """最小 git 仓库：一个信号提交 + 可选 VERSION.json。"""
    os.makedirs(root, exist_ok=True)
    for args in (['init', '-q'], ['config', 'user.email', 't@t'], ['config', 'user.name', 't']):
        subprocess.run([G.git_exe(root)] + args, cwd=root, capture_output=True)
    _write(os.path.join(root, 'publish-pipeline', 'code.js'), '// v1\n')
    if version:
        _write(os.path.join(root, 'publish-pipeline', 'VERSION.json'),
               json.dumps({'version': version, 'date': '2026-12-08'}))
    G.git(root, ['add', '-A'])
    G.git(root, ['commit', '-q', '-m', 'feat(管线): 初始'])
    return root


def _commit(root, msg='feat(管线): 后续'):
    # 内容必须每次都变，否则 git commit 会因无改动而失败（测试假绿）。
    marker = '%s-%s' % (msg, os.urandom(4).hex())
    _write(os.path.join(root, 'publish-pipeline', 'code.js'), '// %s\n' % marker)
    G.git(root, ['add', '-A'])
    G.git(root, ['commit', '-q', '-m', msg])


def _touch_pkg(root, version):
    p = os.path.join(root, '发布更新包', 'PublishCenter-update-%s.zip' % version)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'wb') as f:
        f.write(b'')


class VersionSchemeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='ver-scheme-')

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # 1. 单调递增 + 跨天不重置
    def test_global_seq_monotonic_and_no_daily_reset(self):
        repo = os.path.join(self.tmp, 'repo')
        os.makedirs(repo)
        _touch_pkg(repo, '2026.12.08.0007')
        self.assertEqual(G.next_new_version(repo, today='2026-12-08'), '2026.12.08.0008')
        # 换天不重置，仍接着 0008（未发布前预留号可沿用，日期跟发版当天）
        self.assertEqual(G.next_new_version(repo, today='2026-12-09'), '2026.12.09.0008')
        _touch_pkg(repo, '2026.12.09.0008')
        self.assertEqual(G.next_new_version(repo, today='2026-12-10'), '2026.12.10.0009')

    # 2. 新旧混排
    def test_mixed_generations_order(self):
        cases = [
            ('2026.12.08.0001', '2026.12.08-r9', 1),
            ('2026.12.08.0001', '2026.12.07-r38', 1),
            ('2026.12.08-r9', '2026.12.07-r38', 1),
            ('2026.12.09.0002', '2026.12.08.0001', 1),
        ]
        for newer, older, expect in cases:
            self.assertEqual((G.version_key(newer) > G.version_key(older)) - (G.version_key(newer) < G.version_key(older)), expect,
                             '%s vs %s' % (newer, older))
        # 三个比较实现同一契约
        for v in ('2026.12.08.0007', '2026.12.08-r9', '2026.12.07-r38'):
            self.assertEqual(G.ver_tuple(v), A.ver_tuple(v), v)
            self.assertEqual(G.ver_tuple(v), T._version_seq(v), v)
        # 混排取最大 = 新号
        pool = ['2026.12.07-r38', '2026.12.08-r9', '2026.12.08.0001']
        self.assertEqual(max(pool, key=G.ver_tuple), '2026.12.08.0001')

    # 3. 同号被拒
    def test_same_number_repack_rejected(self):
        repo = _fake_repo(os.path.join(self.tmp, 'repo'), version='2026.12.08.0007')
        G.git(repo, ['tag', 'release-2026.12.08.0007'])
        _touch_pkg(repo, '2026.12.08.0007')
        _commit(repo)
        with self.assertRaises(R.ReleaseError):
            R.pick_version(repo, explicit='2026.12.08.0007')
        # 出包口闸同样拒绝落后/同号
        ok, why = M.version_gate(repo, '2026.12.08.0007')
        self.assertFalse(ok, why)

    # 4. 失败回退不影响序号
    def test_failed_release_keeps_sequence(self):
        repo = _fake_repo(os.path.join(self.tmp, 'repo'), version='2026.12.08.0006')
        G.git(repo, ['tag', 'release-2026.12.08.0006'])
        _touch_pkg(repo, '2026.12.08.0006')
        _commit(repo)
        first, _ = R.pick_version(repo)
        # 日期＝发版当天，所以只钉序号（1209 起本条不再硬编码创建当天的日期，否则跨天必红）
        self.assertTrue(first.endswith('.0007'), first)
        # 模拟发版失败：tag / 包都没留下 → 再取号仍是同一个号（不跳号）
        again, _ = R.pick_version(repo)
        self.assertTrue(again.endswith('.0007'), again)
        # 成功发版后（tag+包存在），下一号才 +1
        G.git(repo, ['tag', 'release-' + first])
        _touch_pkg(repo, first)
        _commit(repo)
        nxt, _ = R.pick_version(repo)
        self.assertTrue(nxt.endswith('.0008'), nxt)

    # 5. 迁移表自洽
    def test_migration_table_consistent(self):
        data = G.read_migration(WS)
        self.assertTrue(data.get('map'), '迁移表为空')
        base = int(data['migrationBaseSeq'])
        mapped = {k: int(v) for k, v in data['map'].items()}
        self.assertGreater(base, max(mapped.values()), 'migrationBaseSeq 必须大于表内最大序号')
        # 旧号按旧语义升序，映射序号也必须升序
        ordered = sorted(mapped, key=G.ver_tuple)
        self.assertEqual([mapped[v] for v in ordered], sorted(mapped.values()))
        # 第一个新号恒大于任何旧号（既按代，也按映射序号）
        first_new = G.format_current_version('2026-12-08', base)
        for old in mapped:
            self.assertGreater(G.ver_tuple(first_new), G.ver_tuple(old), old)


if __name__ == '__main__':
    unittest.main(verbosity=2)
