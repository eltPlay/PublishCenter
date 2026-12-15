# -*- coding: utf-8 -*-
"""整体包生成器临时夹具：真实 collect/write/main、自检失败分支与独立 verify。

仅在 TemporaryDirectory 中造少量假文件；不扫描/打包真实工作空间，不调用部署、git、交接目录复制或服务。
"""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import make_full_package as M
import verify_full_package as V

REG = 'publish-pipeline/auth-manager/enterprises.json'
SCOPE = 'publish-pipeline/auth-manager/client-scope.json'
CFG = 'publish-pipeline/config.json'
CUSTOMER = 'publish-pipeline/customers/fixture.json'
PROFILE = 'publish-pipeline/profiles/夹具企业/demo/Default/Network/Cookies'
ROLE = 'publish-pipeline/auth-state/machine-role.json'
IDENTITY = 'publish-pipeline/auth-state/machine-identity.json'
LIVE_REG = {'list': ['夹具企业'], 'active': '夹具企业', 'portOffsets': {'夹具企业': 100}}
LIVE_CONFIG = {'portBand': 1000, 'recycleDisabledEnterprises': ['夹具企业'],
               'recycleDisabledPairs': ['夹具企业/demo'], 'externalInstances': [{'port': 9900}],
               'platforms': {'demo': {'enabled': True}}, 'behavior': {'maxRetries': 2},
               'deployHttp': {'requireMachineTokens': True}, 'unrelated': 'preserved'}


class GenericPackage(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='generic-package-')
        self.base = Path(self.temp.name)
        self.ws = self.base / 'source'
        self.out = self.base / 'output'
        self.ws.mkdir()
        # Required payloads are fake; only executable bootstrap source is copied read-only.
        bootstrap = Path(M.BOOTSTRAP_PS1).read_bytes()
        for name in set(V.KEYS + ['runtime/git/cmd/git.exe']):
            if name in ('恢复指引.txt', M.BOOTSTRAP_PS1_NAME, M.BOOTSTRAP_BAT_NAME):
                continue
            if name.endswith('/'):
                (self.ws / name).mkdir(parents=True, exist_ok=True)
            else:
                self.put(name, b'fixture')
        self.put('publish-pipeline/scripts/extract_full_package.ps1', bootstrap)
        self.put(REG, json.dumps(LIVE_REG, ensure_ascii=False))
        self.put(SCOPE, '{"夹具企业":{"machine":"fixture-client","platforms":["demo"]}}')
        self.put(CFG, json.dumps(LIVE_CONFIG, ensure_ascii=False))
        self.put(CUSTOMER, '{"enterprise":"夹具企业"}')
        self.put(PROFILE, b'fake-cookie')
        self.put(ROLE, '{"schema":1,"role":"company","machineId":"fixture"}')
        self.put(IDENTITY, '{"fixture":"identity"}')
        self.put('publish-pipeline/auth-manager/auth-state/夹具企业.json', '{}')
        self.put('publish-pipeline/credentials.json', 'fake-secret')
        self.put('publish-pipeline/cred1.json', 'fake-secret')
        self.put('publish-pipeline/sites/official-site/config.json', 'fake-secret')
        self.put('publish-pipeline/skip-days.json', '{}')
        self.put('publish-pipeline/daily-run-log.json', '{}')
        self.put('cookies_playwright.json', 'fake-secret')
        self.put('geo-topics.json', '[{"name":"fixture topic pool"}]')
        self.put('产物库/文档/客户文档.txt', 'retained, not repository-wide redaction')
        self.put('产物库/文档/Agent记忆库/夹具记忆.md', 'memory canonical rides the generic package')
        self.put('知识库/夹具企业/正文.txt', 'fixture knowledge')
        self.put('企业配图/夹具企业/demo.png', b'fake-image')
        self.put('产物库/图片/demo.png', b'fake-image')
        self.before = self.snapshot()
        self.stack = contextlib.ExitStack()
        for key, value in {'WS': str(self.ws), 'PIPE': str(self.ws / 'publish-pipeline'),
                           'LEDGER': str(self.base / 'fixture-ledger.json'),
                           'BOOTSTRAP_PS1': str(self.ws / 'publish-pipeline/scripts/extract_full_package.ps1')}.items():
            self.stack.enter_context(patch.object(M, key, value))
        self.stack.enter_context(patch.object(M.package_provenance, 'compute', return_value={
            'packageVersion': 'V999', 'gitHead': 'fixture', 'baseFingerprint': 'fixture', 'baseFileCount': 1}))

    def tearDown(self):
        try:
            self.assertEqual(self.snapshot(), self.before, 'source fixture was modified')
        finally:
            self.stack.close()
            self.temp.cleanup()
        self.assertFalse(self.base.exists(), 'fixture residue')

    def put(self, name, value):
        p = self.ws / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(value if isinstance(value, bytes) else value.encode('utf-8'))

    def snapshot(self):
        return {str(p.relative_to(self.ws)): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in self.ws.rglob('*') if p.is_file()}

    def generate(self, *flags):
        args = ['make_full_package.py', '--out', str(self.out), '--version', '999', '--no-notes', *flags]
        out = io.StringIO()
        with patch.object(sys, 'argv', args), contextlib.redirect_stdout(out):
            M.main()  # 本函数全部输入/输出与账本已指向临时夹具；绝不跑真实打包
        self.assertIn('企业运行配置自检通过', out.getvalue())
        return self.out / 'PublishCenter-V999.zip'

    def test_default_zip_blank_and_source_unchanged(self):
        path = self.generate()
        with zipfile.ZipFile(path) as z:
            self.assertEqual(json.loads(z.read(REG)), {'list': [], 'active': None, 'portOffsets': {}})
            self.assertEqual(json.loads(z.read(SCOPE)), {})
            config = json.loads(z.read(CFG))
            expected = dict(LIVE_CONFIG, portBand=0, recycleDisabledEnterprises=[], recycleDisabledPairs=[], externalInstances=[])
            self.assertEqual(config, expected)
            self.assertEqual([n for n in z.namelist() if n.startswith('publish-pipeline/profiles/')],
                             ['publish-pipeline/profiles/'])
            for name in (CUSTOMER, PROFILE, ROLE, IDENTITY, 'publish-pipeline/credentials.json',
                         'cookies_playwright.json', 'publish-pipeline/skip-days.json'):
                self.assertNotIn(name, z.namelist())
            self.assertEqual(z.read('geo-topics.json'), b'[]\n')  # 1112 起根活配置置空白模板（dd5addfd）；1214 改名 geo-topics.json；源文件不动由 snapshot 断言
            self.assertNotIn('产物库/文档/客户文档.txt', z.namelist())  # 1112 起产物库/文档只放行 Agent记忆库（dd5addfd）
            self.assertIn('产物库/文档/Agent记忆库/夹具记忆.md', z.namelist())
            self.assertEqual(M.enterprise_payload_problems(z), [])
            self.assertEqual(V.enterprise_payload_problems(z), [])
            self.assertIn('空白通用包', z.read('打包清单.txt').decode('utf-8'))
            self.assertIn('产物库仅留 Agent记忆库', z.read('恢复指引.txt').decode('utf-8'))  # 1112 起措辞（dd5addfd），旧短语「不是全仓」已退役
        with patch.object(sys, 'argv', ['verify_full_package.py', str(path)]), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(V.main(), 0)

    def test_missing_registry_and_scope_still_generate_blank(self):
        for rel in (REG, SCOPE):
            (self.ws / rel).unlink()  # only fake source
        self.before = self.snapshot()
        with zipfile.ZipFile(self.generate()) as z:
            self.assertEqual(M.enterprise_payload_problems(z), [])
            self.assertEqual(V.enterprise_payload_problems(z), [])

    def test_backup_is_explicit_and_independent_of_content_flags(self):
        for flags in [('--with-enterprises',), ('--with-enterprises', '--with-profiles'),
                      ('--with-content', '--with-knowledge'),
                      ('--with-enterprises', '--with-content', '--with-knowledge', '--with-profiles')]:
            with self.subTest(flags=flags), zipfile.ZipFile(self.generate(*flags)) as z:
                backup, profiles = '--with-enterprises' in flags, '--with-profiles' in flags
                self.assertEqual(M.enterprise_payload_problems(z, backup, profiles), [])
                self.assertEqual(V.enterprise_payload_problems(z, backup, profiles), [])
                for rel in (REG, SCOPE, CFG):
                    if backup:
                        self.assertEqual(z.read(rel), (self.ws / rel).read_bytes())
                self.assertEqual(CUSTOMER in z.namelist(), backup)
                self.assertEqual(PROFILE in z.namelist(), profiles)
                self.assertEqual('知识库/夹具企业/正文.txt' in z.namelist(), '--with-knowledge' in flags)
                self.assertEqual('企业配图/夹具企业/demo.png' in z.namelist(), '--with-content' in flags)
                self.assertNotIn(ROLE, z.namelist())
                self.assertNotIn(IDENTITY, z.namelist())
                self.assertNotIn('publish-pipeline/credentials.json', z.namelist())
                if backup:
                    self.assertTrue(V.enterprise_payload_problems(z))  # 默认验包不能误认成通用包

    def test_profiles_without_enterprises_rejected_before_writes(self):
        with self.assertRaises(ValueError):
            M.collect(True)
        with self.assertRaises(SystemExit) as exc:
            self.generate('--with-profiles')
        self.assertEqual(exc.exception.code, 2)
        self.assertFalse(self.out.exists())

    def test_invalid_config_does_not_touch_source_or_ledger(self):
        self.put(CFG, '[]')
        self.before = self.snapshot()
        with self.assertRaises(ValueError):
            self.generate()
        self.assertFalse((self.base / 'fixture-ledger.json').exists())
        self.assertFalse((self.out / 'PublishCenter-V999.zip.part').exists())

    def test_selfcheck_rejects_dirty_overrides_and_does_not_issue_version(self):
        dirty = M.package_overrides()
        dirty[REG] = json.dumps(LIVE_REG).encode('utf-8')
        with patch.object(M, 'package_overrides', return_value=dirty), self.assertRaises(SystemExit) as exc:
            self.generate()
        self.assertEqual(exc.exception.code, 1)
        self.assertFalse((self.base / 'fixture-ledger.json').exists())

    def test_selfcheck_each_runtime_face_can_fail(self):
        clean = M.package_overrides()
        for name, value in [(REG, '{"list":[],"active":null,"portOffsets":{"甲":100}}'),
                            (SCOPE, '{"甲":{}}'), (CUSTOMER, '{}'), (PROFILE, 'fake'), (ROLE, '{}'),
                            (CFG, json.dumps(LIVE_CONFIG))]:
            with self.subTest(name=name):
                data = dict(clean)
                data[name] = value
                with io.BytesIO() as b:
                    with zipfile.ZipFile(b, 'w') as z:
                        for rel, body in data.items():
                            z.writestr(rel, body)
                    with zipfile.ZipFile(b) as z:
                        self.assertTrue(M.enterprise_payload_problems(z))
                        self.assertTrue(V.enterprise_payload_problems(z))

    def test_selfcheck_each_config_field_and_missing_json_red(self):
        base = M.package_overrides()
        cases = []
        for key, value in [('portBand', 1000), ('portBand', False),
                           ('recycleDisabledEnterprises', ['甲']), ('recycleDisabledPairs', ['甲/demo']),
                           ('externalInstances', [{'port': 9000}])]:
            data = dict(base)
            config = json.loads(data[CFG])
            config[key] = value
            data[CFG] = json.dumps(config)
            cases.append((key, data))
        for name in (REG, SCOPE, CFG):
            data = dict(base)
            del data[name]
            cases.append(('missing ' + name, data))
        for label, data in cases:
            with self.subTest(label=label), io.BytesIO() as b:
                with zipfile.ZipFile(b, 'w') as z:
                    for rel, body in data.items():
                        z.writestr(rel, body)
                with zipfile.ZipFile(b) as z:
                    self.assertTrue(M.enterprise_payload_problems(z))

    def test_migration_notes_describe_actual_package_mode(self):
        import export_migration_notes as notes
        for flags, blank, mode in [((), True, 'generic'),
                                   (('--with-enterprises',), False, 'enterprise-backup')]:
            with self.subTest(mode=mode):
                info = notes.facts_from_zip(str(self.generate(*flags)))
                self.assertEqual(info['runtimeBlank'], blank)
                self.assertEqual(info['packageMode'], mode)
                # 说明仅生成在临时夹具内，不调用 build() 的交接目录复制/自测/探机。
                doc = self.base / ('notes-' + mode + '.docx')
                notes.build_docx(info, (None, False), str(doc))
                with zipfile.ZipFile(doc) as z:
                    text = z.read('word/document.xml').decode('utf-8')
                self.assertIn('空白运行企业配置' if blank else '显式企业备份', text)
                self.assertIn('不是全仓客户资料脱敏', text)
                self.assertIn('根 geo-topics.json 是选题池', text)


if __name__ == '__main__':
    unittest.main(verbosity=2)
