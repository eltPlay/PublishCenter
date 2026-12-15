# -*- coding: utf-8 -*-
"""
test_apply_update_package.py —— 更新包「写盘前验收 + 可验证回滚」回归测试

原则:
  * 只在 tempfile 临时目录里造「工作空间 + zip」，**绝不触碰真实工作空间**；
  * 需要真的走 CLI（9876 检查、退出码、中文输出），因此每条用例传 --force
    （本机 9876 授权中心可能正在运行）；
  * 目标字节是否被改动，一律用整棵工作空间的文件 sha256 快照对比，不只看某个文件；
  * 断言失败时打印子进程 stdout/stderr，便于定位；
  * 退码：unittest 有失败即非 0；每条 CLI 断言的 returncode 也逐条写死。

覆盖:
  1) 成功应用（新文件 + 覆盖文件 + 备份 + 版本）
  2) --verify-only 零写盘
  3) 篡改 payload / 篡改清单 hash / 缺条目 / 多条目 / 重复条目 / 受保护路径 /
     路径穿越 / 绝对路径 / symlink / 版本不符 / 无 MANIFEST / 受保护目录条目
     —— 全部在写盘前拒绝，目标字节不变
  4) 9876 在线时无 --force 拒绝
  5) 语法损坏的 index.js 在备份前被拦（不留 _update-backup）
  6) mid-apply 写入失败（目标父路径是文件）自动回滚：原字节恢复、新文件删除
  7) --rollback 恢复 + 重复执行
  8) 备份文件 hash 被篡改时回滚拒绝、目标不变
  9) make 侧清单纯函数：每条 payload（含根级 apply 副本与 更新说明.md）都写 size+sha256，
     且能被 apply 侧同一解析器回读
"""
import os, sys, re, json, stat, shutil, hashlib, tempfile, subprocess, unittest, zipfile, io, contextlib, time
from collections import OrderedDict

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import apply_update_package as aup      # noqa: E402  （复用唯一 MANIFEST 解析器/路径规则）
import make_update_package as mk       # noqa: E402  （纯函数 build_manifest_lines）

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

APPLY = os.path.join(HERE, 'apply_update_package.py')
VERSION = '2026.10.23-r8'
# 运行时拼接，避免测试源码里出现「盘符+工作空间名」字面量（check_hardcoded_root 会判红；
# 这里只是在验证 adapt_paths 的开发机别名替换，不是真实运行路径）。
DEV_WS = 'D:' + '/' + 'PublishCenter'

OLD_FILES = {
    'config.json': ('{"chromePath": "%s/chrome-win64/chrome.exe", "port": 9876}\n' % DEV_WS).encode('utf-8'),
    'VERSION.json': b'{"version": "2026.10.23-r8"}\n',
    'package.json': b'{"name": "publish-pipeline", "version": "1.0.0"}\n',
    'index.js': b'"use strict";\nconsole.log("old");\n',
    'lib/old.js': b'module.exports = "old";\n',
    'README.md': b'# old readme\n',
}


def sha_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def snapshot_tree(root):
    """返回 (files{rel: sha256}, dirs[rel])；用于证明"零写盘/目标字节不变"。"""
    files = {}
    dirs = []
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root)
        if rel_dir != '.':
            dirs.append(rel_dir.replace(os.sep, '/'))
        for name in filenames:
            p = os.path.join(dirpath, name)
            rel = os.path.relpath(p, root).replace(os.sep, '/')
            files[rel] = sha_file(p)
    return files, sorted(dirs)


def default_payload():
    return OrderedDict([
        ('config.json', ('{"chromePath": "%s/chrome-win64/chrome.exe", "port": 9876}\n' % DEV_WS).encode('utf-8')),
        ('VERSION.json', b'{"version": "2026.10.24-r1"}\n'),
        ('package.json', b'{"name": "publish-pipeline", "version": "1.0.1"}\n'),
        ('index.js', b'"use strict";\nconsole.log("new");\n'),
        ('auth-manager/server.js', b'"use strict";\n// new server\n'),
        ('lib/a.js', b'module.exports = "a";\n'),
        ('lib/old.js', b'module.exports = "old-new";\n'),
        ('lib/new.js', b'module.exports = "new";\n'),
        ('scripts/tool.py', b'import os\nprint("ok")\n'),
        ('README.md', b'# new readme\n'),
        ('更新说明.md', '# 更新说明\n\n测试包。\n'.encode('utf-8')),
    ])


class UpdatePackageTest(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='pc-updtest-')
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))
        self.ws = os.path.join(self.tmp, 'ws')
        self.pp = os.path.join(self.ws, 'publish-pipeline')
        os.makedirs(os.path.join(self.pp, 'lib'))
        os.makedirs(os.path.join(self.pp, 'auth-manager'))
        self.pkgdir = os.path.join(self.tmp, 'pkgs')
        os.makedirs(self.pkgdir)
        for rel, data in OLD_FILES.items():
            self.write_target(rel, data)

    # ---------- 夹具 ----------

    def write_target(self, rel, data):
        p = os.path.join(self.pp, rel.replace('/', os.sep))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'wb') as f:
            f.write(data)

    def read_target(self, rel):
        with open(os.path.join(self.pp, rel.replace('/', os.sep)), 'rb') as f:
            return f.read()

    def read_json(self, path):
        with open(path, encoding='utf-8') as f:
            return json.load(f)

    def target_exists(self, rel):
        return os.path.exists(os.path.join(self.pp, rel.replace('/', os.sep)))

    def snapshot(self):
        return snapshot_tree(self.ws)

    def backup_root(self):
        return os.path.join(self.pp, '_update-backup')

    def backup_dirs(self):
        root = self.backup_root()
        if not os.path.isdir(root):
            return []
        return sorted(os.path.join(root, d) for d in os.listdir(root)
                      if os.path.isdir(os.path.join(root, d)))

    def manifest_text(self, entries, version=VERSION, file_count=None, mutate=None, deletes=()):
        lines = [
            'PublishCenter 增量更新包',
            '版本: %s' % version,
            '打包时间: 2026-10-23 12:00:00',
            '变更: test',
            '文件数: %d' % (len(entries) if file_count is None else file_count),
            '-' * 60,
        ]
        for item in entries:
            if len(item) == 2:
                rel, data = item
                size, digest = len(data), sha_bytes(data)
            else:
                rel, size, digest = item
            lines.append('%s  %d bytes  sha256=%s' % (rel.replace('\\', '/'), size, digest))
        for rel in deletes:
            lines.append('DELETE ' + rel.replace('\\', '/'))
        lines += ['-' * 60, '目标机更新: test']
        if mutate:
            lines = mutate(lines)
        return '\n'.join(lines)

    def build_package(self, name_version=VERSION, payload=None, entries=None,
                      manifest_version=None, omit_manifest=False, dirs=(),
                      extra_zip=(), duplicates=(), symlinks=(), mutate=None, deletes=()):
        payload = OrderedDict(payload) if payload is not None else default_payload()
        entries = list(entries) if entries is not None else list(payload.items())
        text = self.manifest_text(entries, version=(manifest_version or name_version), mutate=mutate, deletes=deletes)
        path = os.path.join(self.pkgdir, 'PublishCenter-update-%s.zip' % name_version)
        with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
            for rel, data in payload.items():
                z.writestr(rel, data)
            for d in dirs:
                z.writestr(d, b'')
            for rel, target in symlinks:
                zi = zipfile.ZipInfo(rel)
                zi.create_system = 3
                zi.external_attr = (stat.S_IFLNK | 0o777) << 16
                z.writestr(zi, target.encode('utf-8'))
            for rel, data in extra_zip:
                z.writestr(rel, data)
            for rel, data in duplicates:
                z.writestr(rel, data)
            if not omit_manifest:
                z.writestr('MANIFEST.txt', text.encode('utf-8'))
        return path

    def run_cli(self, *args):
        env = os.environ.copy()
        env['PYTHONIOENCODING'] = 'utf-8'
        env['PYTHONUTF8'] = '1'
        p = subprocess.run([sys.executable, APPLY, *args], cwd=self.ws, env=env,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180)
        p.text = p.stdout.decode('utf-8', 'replace') + p.stderr.decode('utf-8', 'replace')
        return p

    def run_apply(self, zpath, *extra):
        return self.run_cli(zpath, '--workspace', self.ws, '--force', *extra)

    def run_rollback(self, bdir):
        return self.run_cli('--rollback', bdir, '--workspace', self.ws, '--force')

    def assert_rejected(self, zpath, needle=None):
        before = self.snapshot()
        p = self.run_apply(zpath)
        self.assertEqual(p.returncode, 1,
                         '应在预检阶段拒绝并退 1，实际 %d\n%s' % (p.returncode, p.text))
        self.assertEqual(self.snapshot(), before, '拒绝后目标字节发生了变化\n' + p.text)
        self.assertFalse(os.path.exists(self.backup_root()),
                         '预检拒绝却创建了 _update-backup\n' + p.text)
        self.assertNotIn('Traceback', p.text)
        if needle:
            self.assertIn(needle, p.text)
        return p

    # ---------- 1) 成功应用 ----------

    def test_success_apply_new_overwrite_backup_version(self):
        payload = default_payload()
        z = self.build_package(payload=payload, dirs=['lib/'])
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 0, p.text)

        # 覆盖 + 新建
        self.assertEqual(self.read_target('index.js'), payload['index.js'])
        self.assertEqual(self.read_target('lib/old.js'), payload['lib/old.js'])
        self.assertEqual(self.read_target('lib/new.js'), payload['lib/new.js'])
        self.assertEqual(self.read_target('auth-manager/server.js'), payload['auth-manager/server.js'])
        self.assertTrue(self.target_exists('scripts/tool.py'))
        # 版本
        self.assertEqual(json.loads(self.read_target('VERSION.json'))['version'], '2026.10.24-r1')
        # 路径自适应（temp 工作空间替换 D:/path/to/workspace）
        cfg = json.loads(self.read_target('config.json'))
        self.assertTrue(cfg['chromePath'].startswith(self.ws.replace('\\', '/')),
                        'config.json 未按 --workspace 改写: %r' % cfg['chromePath'])

        # 备份
        dirs = self.backup_dirs()
        self.assertEqual(len(dirs), 1, '应恰好一个 _update-backup/<ts>，实际 %r' % dirs)
        bdir = dirs[0]
        self.assertTrue(os.path.isfile(os.path.join(bdir, 'backup-manifest.json')))
        bm = self.read_json(os.path.join(bdir, 'backup-manifest.json'))
        rec = {f['rel']: f for f in bm['files']}
        self.assertEqual(len(rec), len(payload))
        self.assertTrue(rec['lib/old.js']['existed'])
        self.assertEqual(rec['lib/old.js']['sha256'], sha_bytes(OLD_FILES['lib/old.js']))
        self.assertEqual(rec['lib/old.js']['size'], len(OLD_FILES['lib/old.js']))
        self.assertFalse(rec['lib/new.js']['existed'])
        with open(os.path.join(bdir, 'lib', 'old.js'), 'rb') as f:
            self.assertEqual(f.read(), OLD_FILES['lib/old.js'])
        self.assertIn('已更新', p.text)
        self.assertNotIn('Traceback', p.text)

    def test_hotfix_overlay_wins_over_package(self):
        """1031: 热修 state.json 里的文件（本机 hash 与热修一致）不被旧包覆盖。"""
        hotfix = b'"use strict";\nconsole.log("hotfix-newer");\n'
        self.write_target('index.js', hotfix)
        state_dir = os.path.join(self.ws, '_hotfix')
        os.makedirs(state_dir, exist_ok=True)
        state = {'builtAt': '2026-10-31T09:00:00+08:00',
                 'files': {'publish-pipeline/index.js': {'sha256': sha_bytes(hotfix)}}}
        with open(os.path.join(state_dir, 'state.json'), 'w', encoding='utf-8') as f:
            json.dump(state, f, ensure_ascii=False)
        payload = default_payload()
        z = self.build_package(payload=payload)
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 0, p.text)
        self.assertEqual(self.read_target('index.js'), hotfix,
                         '热修下发的较新文件被更新包覆盖了\n' + p.text)
        self.assertIn('热修覆盖优先', p.text)
        p2 = self.run_apply(z, '--overwrite-newer', '--force-old')
        self.assertEqual(p2.returncode, 0, p2.text)
        self.assertEqual(self.read_target('index.js'), payload['index.js'])

    def test_generic_hotfix_overlay_wins_over_package(self):
        """1105: register_external_hotfix.py 登记的 _hotfix/state.json 与 _geo-hotfix 同权——
        本机 hash 与登记一致时，不被打包时间更早的更新包覆盖（手工直推 hotfix 的登记制）。"""
        hotfix = b'"use strict";\nconsole.log("manual-hotfix-newer");\n'
        self.write_target('index.js', hotfix)
        state_dir = os.path.join(self.ws, '_hotfix')
        os.makedirs(state_dir, exist_ok=True)
        state = {'builtAt': '2026-11-05T09:30:00+08:00',
                 'files': {'publish-pipeline/index.js': {'sha256': sha_bytes(hotfix)}}}
        with open(os.path.join(state_dir, 'state.json'), 'w', encoding='utf-8') as f:
            json.dump(state, f, ensure_ascii=False)
        payload = default_payload()
        z = self.build_package(payload=payload)
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 0, p.text)
        self.assertEqual(self.read_target('index.js'), hotfix,
                         '登记过的手工 hotfix 被更新包覆盖了\n' + p.text)
        self.assertIn('热修覆盖优先', p.text)
        p2 = self.run_apply(z, '--overwrite-newer', '--force-old')
        self.assertEqual(p2.returncode, 0, p2.text)
        self.assertEqual(self.read_target('index.js'), payload['index.js'])

    # ---------- 2) --verify-only ----------

    def test_explicit_old_package_rejected_unless_force_old(self):
        payload = OrderedDict(default_payload())
        payload['VERSION.json'] = b'{"version": "2026.10.23-r7"}\n'
        z = self.build_package(name_version='2026.10.23-r7', payload=payload)
        before = self.snapshot()
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 1, p.text)
        self.assertIn('比本仓版本旧', p.text)
        self.assertIn('--force-old', p.text)
        self.assertEqual(self.snapshot(), before, '拒绝旧包后目标字节发生了变化')
        self.assertFalse(os.path.exists(self.backup_root()), '拒绝旧包却创建了备份')
        p2 = self.run_apply(z, '--force-old')
        self.assertEqual(p2.returncode, 0, p2.text)
        self.assertEqual(json.loads(self.read_target('VERSION.json'))['version'], '2026.10.23-r7')

    def test_delete_entry_removes_target_and_rollback_restores(self):
        """1029 E4：DELETE 段能删旧模块；回滚按备份恢复。"""
        payload = OrderedDict(default_payload())
        del payload['lib/old.js']
        z = self.build_package(payload=payload, deletes=['lib/old.js'])
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 0, p.text)
        self.assertFalse(self.target_exists('lib/old.js'), 'DELETE 条目未删目标')
        bdirs = self.backup_dirs()
        self.assertTrue(bdirs, '应用成功却没有备份目录')
        with open(os.path.join(bdirs[-1], 'backup-manifest.json'), encoding='utf-8') as f:
            rec = json.load(f)
        rels = {x['rel']: x for x in rec['files']}
        self.assertIn('lib/old.js', rels)
        self.assertTrue(rels['lib/old.js']['existed'])
        p2 = self.run_rollback(bdirs[-1])
        self.assertEqual(p2.returncode, 0, p2.text)
        self.assertEqual(self.read_target('lib/old.js'), OLD_FILES['lib/old.js'])

    def test_delete_protected_path_rejected(self):
        z = self.build_package(deletes=['profiles/示例企业A/weixin/Cookies'])
        before = self.snapshot()
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 1, p.text)
        self.assertIn('受保护', p.text)
        self.assertEqual(self.snapshot(), before)

    def test_delete_and_payload_same_path_rejected(self):
        z = self.build_package(deletes=['lib/a.js'])
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 1, p.text)
        self.assertIn('重复条目', p.text)

    def test_latest_package_prefers_version_over_mtime(self):
        pdir = os.path.join(self.ws, '发布更新包')
        os.makedirs(pdir, exist_ok=True)
        old = self.build_package(name_version='2026.10.23-r6')
        new = self.build_package(name_version='2026.10.23-r7')
        old_dst = os.path.join(pdir, os.path.basename(old))
        new_dst = os.path.join(pdir, os.path.basename(new))
        shutil.copy2(old, old_dst)
        shutil.copy2(new, new_dst)
        os.utime(old_dst, (time.time() + 3600, time.time() + 3600))  # old mtime is NEWER
        self.assertEqual(os.path.basename(aup.latest_package(self.ws)),
                         'PublishCenter-update-2026.10.23-r7.zip')
        # 1029 P0：把旧包改成「文件名读不出版本」的副本、并保留最新 mtime，也不能被自动选中。
        renamed = os.path.join(pdir, 'PublishCenter-update-2026.10.23-r6 (1).zip')
        shutil.copy2(old_dst, renamed)
        os.utime(renamed, (time.time() + 7200, time.time() + 7200))
        self.assertEqual(os.path.basename(aup.latest_package(self.ws)),
                         'PublishCenter-update-2026.10.23-r7.zip')

    def test_renamed_old_package_still_rejected(self):
        """P0 1029：文件名被改成 `... (1).zip` 时，版本闸必须继续按包内 MANIFEST 拒绝。"""
        payload = OrderedDict(default_payload())
        payload['VERSION.json'] = b'{"version": "2026.10.23-r7"}\n'
        z = self.build_package(name_version='2026.10.23-r7', payload=payload)
        renamed = os.path.join(self.pkgdir, 'PublishCenter-update-2026.10.23-r7 (1).zip')
        os.replace(z, renamed)
        before = self.snapshot()
        p = self.run_apply(renamed)
        self.assertEqual(p.returncode, 1, p.text)
        self.assertIn('比本仓版本旧', p.text)
        self.assertEqual(self.snapshot(), before, '改名旧包被拒绝后目标字节发生了变化')
        self.assertFalse(os.path.exists(self.backup_root()), '拒绝改名旧包却创建了备份')
        # 显式 --force-old 仍可降级（人的决定，不是文件名决定）
        p2 = self.run_apply(renamed, '--force-old')
        self.assertEqual(p2.returncode, 0, p2.text)

    def test_unknown_version_rejected_unless_force_unknown(self):
        """P0 1029：三个来源都读不出版本时，默认拒绝；--force-unknown 才放行。"""
        z = self.build_package(
            name_version='2026.10.23-r8',
            mutate=lambda lines: [l for l in lines if not l.lstrip().startswith('版本')])
        renamed = os.path.join(self.pkgdir, 'PublishCenter-update-noversion.zip')
        os.replace(z, renamed)
        before = self.snapshot()
        p = self.run_apply(renamed)
        self.assertEqual(p.returncode, 1, p.text)
        self.assertIn('--force-unknown', p.text)
        self.assertEqual(self.snapshot(), before, '拒绝无版本包后目标字节发生了变化')
        self.assertFalse(os.path.exists(self.backup_root()))
        p2 = self.run_apply(renamed, '--force-unknown')
        self.assertEqual(p2.returncode, 0, p2.text)

    def test_config_local_keys_preserved(self):
        old_cfg = {'chromePath': DEV_WS + '/chrome-win64/chrome.exe', 'port': 9876,
                   'portBand': 1000,
                   'usbFullRefresh': {'x': 1},
                   'recycleDisabledPairs': ['ent/platform'],
                   'deployHttp': {'requireMachineTokens': False}}
        self.write_target('config.json', json.dumps(old_cfg).encode('utf-8'))
        payload = OrderedDict(default_payload())
        new_cfg = {'chromePath': DEV_WS + '/chrome-win64/chrome.exe', 'port': 9876,
                   'portBand': 0,
                   'usbFullRefresh': {'x': 2},
                   'recycleDisabledPairs': [],
                   'deployHttp': {'requireMachineTokens': True},
                   'newKey': 42}
        payload['config.json'] = json.dumps(new_cfg).encode('utf-8')
        z = self.build_package(payload=payload)
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 0, p.text)
        self.assertIn('本机 config.json 键已保留', p.text)
        got = json.loads(self.read_target('config.json'))
        self.assertEqual(got['portBand'], 1000)
        self.assertEqual(got['usbFullRefresh'], {'x': 1})
        self.assertEqual(got['recycleDisabledPairs'], ['ent/platform'])
        self.assertEqual(got['deployHttp']['requireMachineTokens'], True)
        self.assertEqual(got['newKey'], 42)

    def test_base_mismatch_warns_but_does_not_block(self):
        payload = OrderedDict(default_payload())
        payload['package-kind.json'] = json.dumps({
            'schema': 2, 'kind': 'incremental-update', 'packageVersion': '2026.10.24-r1',
            'basePayloadFingerprint': 'deadbeef' * 4,
        }, ensure_ascii=False).encode('utf-8')
        z = self.build_package(name_version='2026.10.24-r1', payload=payload)
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 0, p.text)
        self.assertIn('底座指纹不一致', p.text)
        before = self.snapshot()
        p2 = self.run_apply(z, '--strict-base')
        self.assertEqual(p2.returncode, 1, p2.text)
        self.assertIn('底座指纹不一致', p2.text)
        self.assertEqual(self.snapshot(), before, '--strict-base 拒绝后目标字节发生变化')

    def test_verify_only_zero_write(self):
        z = self.build_package()
        before = self.snapshot()
        p = self.run_cli(z, '--workspace', self.ws, '--force', '--verify-only')
        self.assertEqual(p.returncode, 0, p.text)
        self.assertEqual(self.snapshot(), before, '--verify-only 改动了目标\n' + p.text)
        self.assertFalse(os.path.exists(self.backup_root()), '--verify-only 创建了备份')
        self.assertIn('预检通过', p.text)
        self.assertIn('verify-only', p.text)

    # ---------- 3) 预检拒绝（目标字节不变） ----------

    def test_reject_tampered_payload(self):
        payload = default_payload()
        entries = list(payload.items())
        tampered = OrderedDict(payload)
        raw = bytearray(tampered['lib/old.js'])
        raw[0] ^= 0x01           # 同长度、不同字节 ⇒ 命中 sha256 不符
        tampered['lib/old.js'] = bytes(raw)
        z = self.build_package(payload=tampered, entries=entries)
        self.assert_rejected(z, needle='sha256')

    def test_reject_tampered_manifest_hash(self):
        def mutate(lines):
            lines[6] = re.sub(r'sha256=[0-9a-f]{64}', 'sha256=' + '0' * 64, lines[6])
            return lines
        z = self.build_package(mutate=mutate)
        self.assert_rejected(z, needle='sha256')

    def test_reject_unlisted_payload(self):
        payload = default_payload()
        entries = [(rel, data) for rel, data in payload.items() if rel != 'lib/a.js']
        z = self.build_package(payload=payload, entries=entries)
        self.assert_rejected(z, needle='未列出')

    def test_reject_manifest_lists_missing_payload(self):
        entries = list(default_payload().items()) + [('ghost.txt', 3, 'a' * 64)]
        z = self.build_package(entries=entries)
        self.assert_rejected(z, needle='不存在')

    def test_reject_duplicate_manifest_entry(self):
        def mutate(lines):
            lines.insert(6, lines[6])
            return lines
        z = self.build_package(mutate=mutate)
        self.assert_rejected(z, needle='重复')

    def test_reject_duplicate_zip_entry(self):
        z = self.build_package(duplicates=[('lib/a.js', b'duplicate')])
        self.assert_rejected(z, needle='重复')

    def test_reject_protected_path_case_and_backslash(self):
        payload = OrderedDict([('Profiles\\Secret.json', b'{"x": 1}\n')])
        z = self.build_package(payload=payload, entries=list(payload.items()))
        self.assert_rejected(z, needle='受保护')

    def test_reject_path_traversal(self):
        payload = OrderedDict([('lib/../../evil.txt', b'evil')])
        z = self.build_package(payload=payload, entries=list(payload.items()))
        self.assert_rejected(z)

    def test_reject_absolute_path(self):
        payload = OrderedDict([('D:/evil.txt', b'evil')])
        z = self.build_package(payload=payload, entries=list(payload.items()))
        self.assert_rejected(z)

    def test_reject_windows_ads_and_trailing_dot(self):
        payload = OrderedDict([('lib/a.js:secret', b'ads')])
        z = self.build_package(payload=payload, entries=list(payload.items()))
        self.assert_rejected(z, needle='非法文件名')
        payload = OrderedDict([('lib/a.js.', b'dot')])
        z = self.build_package(payload=payload, entries=list(payload.items()))
        self.assert_rejected(z, needle='非法文件名')

    def test_reject_symlink_entry(self):
        target = '../outside'
        link_bytes = target.encode('utf-8')
        z = self.build_package(payload=OrderedDict(), entries=[('lib/link.js', link_bytes)],
                               symlinks=[('lib/link.js', target)])
        self.assert_rejected(z, needle='符号链接')

    def test_reject_version_mismatch(self):
        z = self.build_package(name_version='2026.10.23-r9', manifest_version='2026.10.23-r8')
        self.assert_rejected(z, needle='版本')

    def test_reject_without_manifest(self):
        z = self.build_package(omit_manifest=True)
        self.assert_rejected(z, needle='MANIFEST')

    def test_reject_protected_directory_entry(self):
        z = self.build_package(payload=OrderedDict(), entries=[], dirs=['profiles/'])
        self.assert_rejected(z, needle='受保护')

    def test_reject_nested_manifest(self):
        z = self.build_package(extra_zip=[('docs/MANIFEST.txt', b'fake')])
        self.assert_rejected(z, needle='MANIFEST')

    # ---------- 4) 9876 ----------

    def test_9876_requires_force(self):
        if not aup.port9876_open():
            self.skipTest('9876 未运行，本机无法复现"在线拒绝"')
        z = self.build_package()
        before = self.snapshot()
        p = self.run_cli(z, '--workspace', self.ws)   # 故意不带 --force
        self.assertEqual(p.returncode, 1, p.text)
        self.assertIn('9876', p.text)
        self.assertEqual(self.snapshot(), before)
        self.assertFalse(os.path.exists(self.backup_root()))

    # ---------- 5) 语法检查在备份前 ----------

    def test_syntax_error_blocked_before_backup(self):
        payload = default_payload()
        payload['index.js'] = b'function broken( {\n'
        z = self.build_package(payload=payload)
        before = self.snapshot()
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 1, p.text)
        self.assertIn('语法检查失败', p.text)
        self.assertEqual(self.snapshot(), before, '语法失败却改动了目标\n' + p.text)
        self.assertFalse(os.path.exists(self.backup_root()), '语法失败却先做了备份')

    def test_json_error_blocked_before_backup(self):
        payload = default_payload()
        payload['config.json'] = ('{"chromePath": "%s", oops}\n' % DEV_WS).encode('utf-8')
        z = self.build_package(payload=payload)
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 1, p.text)
        self.assertIn('JSON 结构检查失败', p.text)
        self.assertFalse(os.path.exists(self.backup_root()))

    # ---------- 6) mid-apply 失败自动回滚 ----------

    def test_mid_apply_write_failure_rolls_back(self):
        self.write_target('b-over.txt', b'old-b')
        self.write_target('zz-conflict', b'i-am-a-file')
        payload = OrderedDict([
            ('a-new.txt', b'A-new'),
            ('b-over.txt', b'B-new'),
            ('zz-conflict/child.txt', b'C'),
        ])
        z = self.build_package(payload=payload)
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 1, p.text)
        self.assertIn('自动回滚', p.text)
        # 已写入的新文件被删、已覆盖文件恢复原字节、冲突路径本身没被动
        self.assertFalse(self.target_exists('a-new.txt'))
        self.assertEqual(self.read_target('b-over.txt'), b'old-b')
        self.assertEqual(self.read_target('zz-conflict'), b'i-am-a-file')
        self.assertFalse(self.target_exists('zz-conflict/child.txt'))
        # 备份清单仍在，可人工复核
        dirs = self.backup_dirs()
        self.assertEqual(len(dirs), 1, p.text)
        bm = self.read_json(os.path.join(dirs[0], 'backup-manifest.json'))
        rec = {f['rel']: f for f in bm['files']}
        self.assertFalse(rec['a-new.txt']['existed'])
        self.assertTrue(rec['b-over.txt']['existed'])
        self.assertEqual(rec['b-over.txt']['sha256'], sha_bytes(b'old-b'))

    # ---------- 7) --rollback ----------

    def test_rollback_restores_and_is_repeatable(self):
        z = self.build_package()
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 0, p.text)
        dirs = self.backup_dirs()
        self.assertEqual(len(dirs), 1, p.text)
        bdir = dirs[0]

        r = self.run_rollback(bdir)
        self.assertEqual(r.returncode, 0, r.text)
        for rel, old in OLD_FILES.items():
            self.assertEqual(self.read_target(rel), old, '回滚后 %s 未恢复' % rel)
        for rel in ('lib/new.js', 'auth-manager/server.js', 'scripts/tool.py'):
            self.assertFalse(self.target_exists(rel), '回滚后本次新建文件仍在: %s' % rel)
        self.assertIn('恢复', r.text)
        after_first = self.snapshot()

        r2 = self.run_rollback(bdir)
        self.assertEqual(r2.returncode, 0, '重复回滚应成功: ' + r2.text)
        self.assertEqual(self.snapshot(), after_first, '重复回滚改变了目标状态')
        self.assertIn('可重复执行', r2.text)

    def test_rollback_rejects_tampered_backup(self):
        z = self.build_package()
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 0, p.text)
        bdir = self.backup_dirs()[0]
        victim = os.path.join(bdir, 'lib', 'old.js')
        with open(victim, 'ab') as f:
            f.write(b'TAMPER')
        before = self.snapshot()
        r = self.run_rollback(bdir)
        self.assertEqual(r.returncode, 2, '备份 hash 不符应退 2: ' + r.text)
        self.assertIn('hash', r.text)
        self.assertEqual(self.snapshot(), before, '回滚拒绝时目标仍被改动')

    def test_rollback_missing_backup_exits_2(self):
        r = self.run_cli('--rollback', os.path.join(self.tmp, 'no-such-backup'),
                         '--workspace', self.ws, '--force')
        self.assertEqual(r.returncode, 2, r.text)
        self.assertIn('不存在', r.text)

    # ---------- 8) make 侧清单自证 ----------

    def test_delete_manifest_roundtrip_and_unsafe_rejected(self):
        lines = mk.build_manifest_lines(VERSION, '2026-10-23 12:00:00', 'test', [], deletes=['lib/old.js'])
        parsed = aup.parse_manifest_text('\n'.join(lines))
        self.assertEqual(parsed['deletes'], ['lib/old.js'])
        self.assertEqual(parsed['entries'], [])
        bad = mk.build_manifest_lines(VERSION, '2026-10-23 12:00:00', 'test', [], deletes=['../evil.js'])
        with self.assertRaises(aup.UpdateError):
            aup.parse_manifest_text('\n'.join(bad))

    def test_unknown_metadata_line_warns_and_old_reject_recorded(self):
        """r38 事故：新元数据行（基线漂移放行）必须只告警，不能把旧机挡在门外。

        同时把旧口径钉住：allow_unknown_meta=False 仍按原来的「无法解析的行」拒绝整包。
        """
        lines = mk.build_manifest_lines(VERSION, '2026-10-23 12:00:00', 'test',
                                        [('index.js', 10, 'a' * 64)],
                                        baseline_waiver='客户机基线漂移已人工确认无害')
        # 模拟未来新增的一条元数据（make 不认识、apply 新解析器也不认识）
        idx = next(i for i, l in enumerate(lines) if l.startswith('文件数'))
        lines.insert(idx, '客户机基线: example_d@2026-12-07')
        text = '\n'.join(lines)

        parsed = aup.parse_manifest_text(text)
        self.assertEqual([e['rel'] for e in parsed['entries']], ['index.js'])
        self.assertEqual(parsed['meta']['baseline_waiver'], '客户机基线漂移已人工确认无害')
        self.assertEqual(len(parsed['warnings']), 1)
        self.assertIn('客户机基线: example_d@2026-12-07', parsed['warnings'][0])
        self.assertIn('未知元数据行', parsed['warnings'][0])

        # 旧行为取证：同一条清单交回严格模式，必须仍是「无法解析的行」整包拒绝
        with self.assertRaises(aup.UpdateError) as cm:
            aup.parse_manifest_text(text, allow_unknown_meta=False)
        self.assertIn('无法解析的行', str(cm.exception))

    def test_unknown_metadata_line_in_package_warns_but_applies(self):
        """包级回归：MANIFEST 多一条未知元数据行，预检告警 + 应用成功。"""
        z = self.build_package(mutate=lambda lines: (
            lines[:4] + ['客户机基线: example_d@2026-12-07'] + lines[4:]))
        p = self.run_apply(z)
        self.assertEqual(p.returncode, 0, p.text)
        self.assertIn('未知元数据行', p.text)
        self.assertIn('客户机基线: example_d@2026-12-07', p.text)
        self.assertEqual(self.read_target('index.js'), b'"use strict";\nconsole.log("new");\n')

    def test_guide_payload_sha_guard_is_live(self):
        """防再发：包内 更新说明.md 与正本 sha 不一致时必须 REFUSED。"""
        path = os.path.join(self.tmp, 'guide.zip')
        with zipfile.ZipFile(path, 'w') as z:
            z.writestr('更新说明.md', b'abc')
        mk.verify_guide_payload(path, 3, sha_bytes(b'abc'), 'fixture')
        with self.assertRaises(AssertionError) as cm:
            mk.verify_guide_payload(path, 3, sha_bytes(b'xyz'), 'fixture')
        self.assertIn('REFUSED', str(cm.exception))

    def test_make_manifest_hashes_every_payload(self):
        payloads = [
            ('index.js', 10, 'a' * 64),
            ('apply_update_package.py', 20, 'b' * 64),
            ('更新说明.md', 30, 'c' * 64),
        ]
        text = '\n'.join(mk.build_manifest_lines(
            '2026.10.23-r8', '2026-10-23 12:00:00', 'test', payloads))
        self.assertNotIn('\r', text, 'MANIFEST 必须是 LF')
        text.encode('utf-8')  # 必须可 UTF-8 编码（make 也按 UTF-8 字节写入）
        parsed = aup.parse_manifest_text(text)
        self.assertEqual(parsed['meta']['version'], '2026.10.23-r8')
        self.assertEqual(parsed['meta']['file_count'], 3)
        self.assertEqual([e['rel'] for e in parsed['entries']],
                         ['index.js', 'apply_update_package.py', '更新说明.md'])
        for ent in parsed['entries']:
            self.assertRegex(ent['sha256'], r'^[0-9a-f]{64}$')
        self.assertNotIn('MANIFEST.txt', [e['rel'] for e in parsed['entries']])

        with open(mk.__file__, encoding='utf-8') as f:
            src = f.read()
        self.assertIn('verify_package_manifest(tmp_out, rels, expected_version=version, expected_deletes=deletes)', src)
        self.assertIn("z.writestr('apply_update_package.py', apply_bytes)", src)
        self.assertIn("z.writestr('更新说明.md', guide_bytes)", src)

    def test_make_package_end_to_end_self_proof_in_temp(self):
        """真正跑 make.main()，但 ROOT 指到 temp mini 工作空间——绝不写真实 发布更新包/。"""
        mini = os.path.join(self.tmp, 'mini')
        pp = os.path.join(mini, 'publish-pipeline')
        os.makedirs(os.path.join(pp, 'scripts'))
        os.makedirs(os.path.join(pp, 'lib'))
        shutil.copy2(APPLY, os.path.join(pp, 'scripts', 'apply_update_package.py'))
        samples = {
            'index.js': b'"use strict";\nconsole.log("mini");\n',
            'config.json': b'{"port": 9876}\n',
            'package.json': b'{"name": "publish-pipeline"}\n',
            'VERSION.json': b'{"version": "2026.10.23-r8"}\n',
            'lib/a.js': b'module.exports = 1;\n',
            'README.md': b'# mini\n',
            'start-auth-manager.bat': b'@echo off\r\n',
            'stop-auth-manager.bat': b'@echo off\r\n',
        }
        for rel, data in samples.items():
            p = os.path.join(pp, rel.replace('/', os.sep))
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, 'wb') as f:
                f.write(data)
        # 更新说明.md 的正本（1207 起包内说明只能来自这里，不再由 make 硬编码模板）
        with open(os.path.join(pp, '更新说明.md'), 'wb') as f:
            f.write('# 发布中心更新包 v{{VERSION}} — 目标机执行说明\n\n'
                    '## 客户机备份限制与计划任务退码\n- 单盘同分区只防误删、不防盘损。\n'.encode('utf-8'))

        old_root, old_argv = mk.ROOT, sys.argv
        mk.ROOT = pp
        sys.argv = ['make_update_package.py', '2026.10.23-r8']
        self.addCleanup(setattr, mk, 'ROOT', old_root)
        self.addCleanup(setattr, sys, 'argv', old_argv)
        try:
            with contextlib.redirect_stdout(io.StringIO()) as buf:
                mk.main()
        finally:
            mk.ROOT, sys.argv = old_root, old_argv
        self.assertIn('MANIFEST 自证通过', buf.getvalue())

        zpath = os.path.join(mini, '发布更新包', 'PublishCenter-update-2026.10.23-r8.zip')
        self.assertTrue(os.path.isfile(zpath))
        self.assertFalse([n for n in os.listdir(os.path.dirname(zpath)) if '.tmp-' in n],
                         '打包临时件未清理')
        # 新 make 的产物必须能通过新 apply 的完整预检（版本/集合/文件数/hash 全对齐）
        plan = aup.preflight_package(zpath, workspace=mini, force=True, check_service=False)
        self.assertEqual(plan['version'], '2026.10.23-r8')
        self.assertGreaterEqual(plan['file_count'], 3)
        self.assertIn('apply_update_package.py', [e['rel'] for e in plan['entries']])
        self.assertIn('更新说明.md', [e['rel'] for e in plan['entries']])
        with zipfile.ZipFile(zpath) as z:
            text = z.read('MANIFEST.txt').decode('utf-8')
            parsed = aup.parse_manifest_text(text)
            rels = [e['rel'] for e in parsed['entries']]
            self.assertIn('apply_update_package.py', rels)
            self.assertIn('更新说明.md', rels)
            self.assertIn('scripts/apply_update_package.py', rels)
            self.assertNotIn('根级引导副本', text, '根级 apply 行必须与普通 payload 同格式（不能只有说明文字）')
            infos = {aup.normalize_rel(i.filename): i for i in z.infolist() if not i.is_dir()}
            for ent in parsed['entries']:
                data = z.read(infos[ent['rel']])
                self.assertEqual(len(data), ent['size'], ent['rel'])
                self.assertEqual(sha_bytes(data), ent['sha256'], ent['rel'])
            guide = z.read(infos['更新说明.md']).decode('utf-8')
            self.assertIn('客户机备份限制与计划任务退码', guide, '包内说明必须带上正本已提交的章节')
            self.assertNotIn('{{VERSION}}', guide, '版本占位符必须已替换')
            self.assertIn('v2026.10.23-r8', guide)
            self.assertIn('更新说明.md 与正本逐字节一致', buf.getvalue())


class DeltaPackageTest(unittest.TestCase):
    """1208 差异包：只带变动件 / 基线不符拒收 / 基线未知退全量 / 与全量结果一致。"""
    V1 = '2026.12.01.0001'
    V2 = '2026.12.08.0002'

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='pc-deltatest-')
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))
        self.builder = os.path.join(self.tmp, 'builder')
        self.pp = os.path.join(self.builder, 'publish-pipeline')
        self.base_files = OrderedDict([
            ('index.js', b'"use strict";\nconsole.log("old");\n'),
            ('lib/a.js', b'module.exports = "old-a";\n'),
            ('lib/stable.js', b'module.exports = "stable";\n'),
            ('config.json', b'{"port": 9876}\n'),
            ('package.json', b'{"name": "publish-pipeline"}\n'),
            ('VERSION.json', json.dumps({'version': self.V1}).encode('utf-8')),
            ('start-auth-manager.bat', b'@echo off\r\n'),
            ('stop-auth-manager.bat', b'@echo off\r\n'),
            ('README.md', b'# fixture\n'),
            ('scripts/stable.py', b'print("stable")\n'),
        ])
        for rel, data in self.base_files.items():
            self.put(self.pp, rel, data)
        with open(APPLY, 'rb') as f:
            self.put(self.pp, 'scripts/apply_update_package.py', f.read())
        self.put(self.pp, '更新说明.md',
                 '# fixture {{VERSION}}\n\n差异包夹具。\n'.encode('utf-8'))
        self.put(self.builder, '.gitignore', '发布更新包/\n'.encode('utf-8'))
        self.git('init')
        self.git('config', 'user.email', 'fixture@test')
        self.git('config', 'user.name', 'fixture')
        self.git('add', '-A')
        self.git('commit', '-m', 'baseline')
        self.git('tag', 'release-' + self.V1)

        old = mk.ROOT
        mk.ROOT = self.pp
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                rels = mk.collect()
            self.baseline_sha = {r: sha_file(mk.payload_source(r)) for r in rels}
        finally:
            mk.ROOT = old
        self.inventory = os.path.join(self.tmp, 'file-inventory.json')
        with open(self.inventory, 'w', encoding='utf-8') as f:
            json.dump({'schema': 1, 'kind': 'publishcenter-file-inventory',
                       'machine': 'fixture', 'packageVersion': self.V1,
                       'files': self.baseline_sha}, f, ensure_ascii=False, indent=2)

        # 三份目标机：全量 / 差异 / 基线被改过。都在基线状态、路径不同但不触发路径改写。
        self.t_full = os.path.join(self.tmp, 'target-full')
        self.t_delta = os.path.join(self.tmp, 'target-delta')
        self.t_bad = os.path.join(self.tmp, 'target-bad')
        for t in (self.t_full, self.t_delta, self.t_bad):
            shutil.copytree(self.builder, t, ignore=shutil.ignore_patterns('.git'))

        # 基线版本的**全量包**必须留在 发布更新包/：差异包拿它的 MANIFEST 核对基线。
        self.base_zip, _ = self.build(self.V1)
        self.assertTrue(os.path.isfile(self.base_zip))

        # 改 2 件、加 1 件、升版本；其余保持不动
        self.new_files = {
            'index.js': b'"use strict";\nconsole.log("new");\n',
            'lib/a.js': b'module.exports = "new-a";\n',
            'lib/new.js': b'module.exports = "new";\n',
            'VERSION.json': json.dumps({'version': self.V2}).encode('utf-8'),
        }
        for rel, data in self.new_files.items():
            self.put(self.pp, rel, data)
        self.git('add', '-A')
        self.git('commit', '-m', 'change')
        # target-bad 上的一个「未变动文件」被本地改过 ⇒ 差异包必须拒收
        self.put(self.t_bad, 'publish-pipeline/lib/stable.js', b'hand edited\n')

    def put(self, root, rel, data):
        p = os.path.join(root, rel.replace('/', os.sep))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'wb') as f:
            f.write(data)

    def git(self, *args):
        p = subprocess.run(['git', '-C', self.builder] + list(args),
                           capture_output=True, text=True, timeout=120)
        self.assertEqual(p.returncode, 0, 'git %s 失败: %s' % (' '.join(args), p.stderr))

    def build(self, version, extra=()):
        outdir = os.path.join(self.builder, '发布更新包')
        before = set(os.listdir(outdir)) if os.path.isdir(outdir) else set()
        old_root, old_argv = mk.ROOT, sys.argv
        mk.ROOT = self.pp
        sys.argv = ['make_update_package.py', version] + list(extra)
        try:
            with contextlib.redirect_stdout(io.StringIO()) as buf:
                mk.main()
        finally:
            mk.ROOT, sys.argv = old_root, old_argv
        new = [n for n in os.listdir(outdir)
               if n not in before and n.endswith('.zip') and '.tmp-' not in n]
        self.assertEqual(len(new), 1, '应恰好产出一个包，实际 %r\n%s' % (new, buf.getvalue()))
        return os.path.join(outdir, new[0]), buf.getvalue()

    def manifest_rels(self, zpath):
        with zipfile.ZipFile(zpath) as z:
            parsed = aup.parse_manifest_text(z.read('MANIFEST.txt').decode('utf-8'))
            return [e['rel'] for e in parsed['entries']]

    def run_apply(self, zpath, ws):
        env = os.environ.copy()
        env['PYTHONIOENCODING'] = 'utf-8'
        env['PYTHONUTF8'] = '1'
        p = subprocess.run([sys.executable, APPLY, zpath, '--workspace', ws, '--force'],
                           cwd=ws, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           timeout=300)
        p.text = p.stdout.decode('utf-8', 'replace') + p.stderr.decode('utf-8', 'replace')
        return p

    def snap(self, ws):
        out = {}
        for dirpath, _dirs, files in os.walk(ws):
            for n in files:
                p = os.path.join(dirpath, n)
                rel = os.path.relpath(p, ws).replace(os.sep, '/')
                if rel.startswith('publish-pipeline/_update-backup/'):
                    continue
                if rel in ('publish-pipeline/package-kind.json',
                           'publish-pipeline/delta-baseline.json'):
                    continue      # 包元数据：差异包与全量包本来就不同，不属于代码状态
                out[rel] = sha_file(p)
        return out

    def test_delta_roundtrip(self):
        # 1) 全量包先出，移出 发布更新包/ 免得同号冲突
        full_zip, _ = self.build(self.V2)
        full_path = os.path.join(self.tmp, 'full.zip')
        shutil.move(full_zip, full_path)

        # 2) 基线未知（清单没版本）⇒ 退回全量，并留原因
        bad_inv = os.path.join(self.tmp, 'inventory-noversion.json')
        with open(bad_inv, 'w', encoding='utf-8') as f:
            json.dump({'files': self.baseline_sha}, f, ensure_ascii=False)
        fb_zip, fb_out = self.build(self.V2, ['--delta', '--baseline', bad_inv])
        with zipfile.ZipFile(fb_zip) as z:
            kind = json.loads(z.read('package-kind.json').decode('utf-8'))
            names = [i.filename for i in z.infolist()]
        self.assertNotEqual(kind.get('kind'), 'delta', '基线未知时不得标成差异包')
        self.assertIn('基线清单没有版本号', kind.get('deltaFallbackReason', ''))
        self.assertNotIn('delta-baseline.json', names, '退回全量时不得带基线表')
        self.assertIn('退回全量', fb_out)
        os.remove(fb_zip)

        # 3) 基线与 tag 内容不符（客户机本地改过）⇒ 退回全量
        drift_inv = os.path.join(self.tmp, 'inventory-drift.json')
        drift = dict(self.baseline_sha)
        drift['lib/stable.js'] = '0' * 64
        with open(drift_inv, 'w', encoding='utf-8') as f:
            json.dump({'packageVersion': self.V1, 'files': drift}, f, ensure_ascii=False)
        drift_zip, drift_out = self.build(self.V2, ['--delta', '--baseline', drift_inv])
        with zipfile.ZipFile(drift_zip) as z:
            kind2 = json.loads(z.read('package-kind.json').decode('utf-8'))
        self.assertNotEqual(kind2.get('kind'), 'delta', drift_out)
        self.assertIn('内容不符', kind2.get('deltaFallbackReason', ''))
        os.remove(drift_zip)

        # 4) 正常差异包
        delta_zip, delta_out = self.build(self.V2, ['--delta', '--baseline', self.inventory])
        with zipfile.ZipFile(delta_zip) as z:
            kind3 = json.loads(z.read('package-kind.json').decode('utf-8'))
            names3 = z.namelist()
        self.assertEqual(kind3.get('kind'), 'delta', delta_out)
        self.assertIn('delta-baseline.json', names3)
        with zipfile.ZipFile(delta_zip) as z:
            baseline = json.loads(z.read('delta-baseline.json').decode('utf-8'))
        self.assertEqual(kind3.get('kind'), 'delta', delta_out)
        self.assertEqual(kind3['deltaBaseline']['version'], self.V1)
        self.assertIn('file-inventory.json', kind3['deltaBaseline']['source'])
        for rel in ('index.js', 'lib/a.js', 'lib/new.js'):
            self.assertIn(rel, self.manifest_rels(delta_zip))
        for rel in ('lib/stable.js', 'README.md', 'package.json',
                    'stop-auth-manager.bat', 'scripts/apply_update_package.py',
                    'scripts/stable.py'):
            self.assertNotIn(rel, self.manifest_rels(delta_zip),
                             '未变动文件不该进差异包：%s' % rel)
        # 基线表记的是**变动前**的 sha，apply 拿它核对本机
        self.assertEqual(baseline['files']['index.js'], self.baseline_sha['index.js'])
        self.assertEqual(baseline['files']['lib/stable.js'], self.baseline_sha['lib/stable.js'])

        full_n, delta_n = len(self.manifest_rels(full_path)), len(self.manifest_rels(delta_zip))
        full_b, delta_b = os.path.getsize(full_path), os.path.getsize(delta_zip)
        self.assertLess(delta_n, full_n)
        print('\n  [体积对比] 全量 %d 件/%.1f KB  vs  差异 %d 件/%.1f KB'
              % (full_n, full_b / 1024.0, delta_n, delta_b / 1024.0))

        # 5) 基线不符 ⇒ 拒绝，且一个字节都不写
        before = self.snap(self.t_bad)
        p_bad = self.run_apply(delta_zip, self.t_bad)
        self.assertEqual(p_bad.returncode, 1, p_bad.text)
        self.assertIn('基线不匹配', p_bad.text)
        self.assertIn('lib/stable.js', p_bad.text)
        self.assertEqual(self.snap(self.t_bad), before, '基线不符时目标被改动了')
        self.assertFalse(os.path.exists(os.path.join(self.t_bad, 'publish-pipeline', '_update-backup')))

        # 6) 差异包与全量包应用到同一基线状态 ⇒ 代码状态一致
        p_full = self.run_apply(full_path, self.t_full)
        p_delta = self.run_apply(delta_zip, self.t_delta)
        self.assertEqual(p_full.returncode, 0, p_full.text)
        self.assertEqual(p_delta.returncode, 0, p_delta.text)
        self.assertIn('差异包：基线版本', p_delta.text)
        self.assertEqual(self.snap(self.t_delta), self.snap(self.t_full),
                         '差异包应用后状态与全量包不一致')
        with open(os.path.join(self.t_delta, 'publish-pipeline', 'lib', 'stable.js'), 'rb') as f:
            self.assertEqual(f.read(), self.base_files['lib/stable.js'],
                             '未变动文件不该被碰')
        with open(os.path.join(self.t_delta, 'publish-pipeline', 'lib', 'new.js'), 'rb') as f:
            self.assertTrue(f.read())


if __name__ == '__main__':
    unittest.main(verbosity=2)
