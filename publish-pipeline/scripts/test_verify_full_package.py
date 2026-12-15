# -*- coding: utf-8 -*-
"""独立验包器正反夹具：仅内存/TemporaryDirectory，不读写本机活配置。

默认模式不依赖清单声明；旧包缺清单、伪造备份行、空 list 却残留偏移/客户注册都必须红。
运行：runtime/python/python.exe -B -X utf8 publish-pipeline/scripts/test_verify_full_package.py
"""
import contextlib
import copy
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import warnings
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import verify_full_package as V

REG = 'publish-pipeline/auth-manager/enterprises.json'
SCOPE = 'publish-pipeline/auth-manager/client-scope.json'
CFG = 'publish-pipeline/config.json'
EMPTY = {'list': [], 'active': None, 'portOffsets': {}}
CONFIG = {'portBand': 0, 'recycleDisabledEnterprises': [], 'recycleDisabledPairs': [],
          'externalInstances': [], 'platforms': {'demo': {'enabled': True}}, 'behavior': {'maxRetries': 2}}


def payload():
    # 除实际引导件（只读代码）外，全部是自造内容；不复制真实配置/登录态。
    data = {name: b'' for name in V.KEYS}
    data.update({REG: json.dumps(EMPTY), SCOPE: '{}', CFG: json.dumps(CONFIG),
                 '打包清单.txt': '企业图片/产物图片: 未包含\n企业知识库: 未包含',
                 '恢复指引.txt': 'LibreOffice 0xC0000142 安全解压 extract_full_package.ps1 解压整体包.bat '
                             '-DryRun 保留 代码/运行时/依赖 progress.json '
                             '第 0 步 混合态 暂存位 usb_full_refresh',
                 V.BOOTSTRAP_PS1_NAME: Path(V.BOOTSTRAP_PS1_SRC).read_bytes(),
                 V.BOOTSTRAP_BAT_NAME: b'@echo off\r\npowershell -ExecutionPolicy Bypass -File x.ps1\r\n'})
    return data


def archive(data, extra=()):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        for name, value in list(data.items()) + list(extra):
            with warnings.catch_warnings():
                warnings.simplefilter('ignore', UserWarning)  # duplicate-entry negative fixture
                z.writestr(name, value)
    buf.seek(0)
    return buf


class KnowledgeFace(unittest.TestCase):
    def test_skeleton_ok(self):
        self.assertEqual(V.knowledge_leaks(['知识库/', '知识库/示例企业F知识库/',
                                          '知识库/使用说明-知识库按客户下发.md']), [])

    def test_body_md_red(self):
        self.assertEqual(len(V.knowledge_leaks(['知识库/示例企业F知识库/00-知识库总览.md'])), 1)

    def test_cert_image_red(self):
        self.assertEqual(len(V.knowledge_leaks(['知识库/示例企业F知识库/资料/资质证件/商标.jpg'])), 1)

    def test_ledger_red(self):
        self.assertEqual(len(V.knowledge_leaks(['知识库/示例企业A知识库/台账.xlsx', '知识库/示例企业D知识库/巡检.json'])), 2)

    def test_other_tops_ignored(self):
        self.assertEqual(V.knowledge_leaks(['工具脚本/知识库导出.py', '产物库/文档/知识库说明.md']), [])


class EnterpriseFace(unittest.TestCase):
    def check_data(self, data, *, extra=(), backup=False, profiles=False):
        with zipfile.ZipFile(archive(data, extra)) as z:
            return V.enterprise_payload_problems(z, backup, profiles)

    def run_cli(self, data, *flags):
        with tempfile.TemporaryDirectory(prefix='verify-generic-') as temp:
            path = Path(temp) / 'PublishCenter-V999.zip'
            path.write_bytes(archive(data).getvalue())
            out = io.StringIO()
            with patch.object(sys, 'argv', ['verify_full_package.py', str(path), *flags]), contextlib.redirect_stdout(out):
                rc = V.main()
            result = (rc, out.getvalue())
        self.assertFalse(Path(temp).exists(), 'fixture residue')
        return result

    def test_blank_valid_without_manifest(self):
        data = payload()
        del data['打包清单.txt']
        self.assertEqual(self.check_data(data), [])
        self.assertEqual(self.run_cli(data)[0], 0)

    def test_root_topics_and_customer_documents_now_red_1112(self):
        # 1112 用户定：通用包只留功能框架。旧口径是「不在 runtime 边界内即可」，1112 收紧。
        # ① 根选题池非空＝企业真实选题随包外流 → 判负（1214 改名为 geo-topics.json；
        #    旧名 enterprises.json 的存量包也照样按选题池判负）
        data = payload()
        data['geo-topics.json'] = '[{"name":"fixture topic pool"}]'
        self.assertTrue(self.check_data(data))
        legacy = payload()
        legacy['enterprises.json'] = '[{"name":"fixture topic pool"}]'
        self.assertTrue(self.check_data(legacy), '旧名 enterprises.json 非空也必须判负')
        # ② 产物库/文档 混企业文档 → main() 的文档面断言判负
        data2 = payload()
        data2['产物库/文档/客户资料.md'] = 'fixture document deliberately retained'
        rc, out = self.run_cli(data2)
        self.assertEqual(rc, 1, out)

    def test_root_blank_templates_pass(self):
        # 打包器 package_overrides 写出的空白模板形态必须通过
        data = payload()
        data['geo-topics.json'] = '[]'
        data['company_config.json'] = json.dumps({'companyName': '', 'companyIntro': ''})
        data['website_config.json'] = json.dumps({'enterprise': '', 'websiteName': ''})
        self.assertEqual(self.check_data(data), [])

    def test_registry_list_active_offsets_and_schema_each_red(self):
        bad = [{'list': ['甲'], 'active': None, 'portOffsets': {}},
               {'list': [], 'active': '甲', 'portOffsets': {}},
               {'list': [], 'active': None, 'portOffsets': {'甲': 100}},
               {'list': [], 'active': None}, {'list': [], 'active': None, 'portOffsets': {}, 'extra': '甲'},
               [], None, {'list': {}, 'active': None, 'portOffsets': []}]
        for value in bad:
            with self.subTest(registry=value):
                data = payload()
                data[REG] = json.dumps(value)
                self.assertTrue(self.check_data(data))

    def test_config_fields_individually_red(self):
        for key, value in [('portBand', 1000), ('portBand', False), ('portBand', '0'),
                           ('recycleDisabledEnterprises', ['甲']), ('recycleDisabledPairs', ['甲/demo']),
                           ('externalInstances', [{'port': 9000}]), ('externalInstances', {})]:
            with self.subTest(key=key, value=value):
                data, config = payload(), copy.deepcopy(CONFIG)
                config[key] = value
                data[CFG] = json.dumps(config)
                self.assertTrue(self.check_data(data))
        for key in CONFIG:
            if key in ('platforms', 'behavior'):
                continue
            with self.subTest(missing=key):
                data, config = payload(), copy.deepcopy(CONFIG)
                del config[key]
                data[CFG] = json.dumps(config)
                self.assertTrue(self.check_data(data))

    def test_nonempty_scope_red(self):
        data = payload()
        data[SCOPE] = '{"甲":{"machine":"fixture-client","platforms":["demo"]}}'
        self.assertTrue(self.check_data(data))

    def test_missing_corrupt_wrong_type_json_red(self):
        for name in (REG, SCOPE, CFG):
            for value in (None, '{', '[]', 'null'):
                with self.subTest(name=name, value=value):
                    data = payload()
                    if value is None:
                        del data[name]
                    else:
                        data[name] = value
                    self.assertTrue(self.check_data(data))

    def test_customer_json_and_profile_child_even_empty_red(self):
        for name in ['publish-pipeline/customers/fixture.json', 'publish-pipeline/customers/sub/FIXTURE.JSON',
                     'publish-pipeline/profiles/甲/', 'publish-pipeline/profiles/甲/demo/Cookies']:
            with self.subTest(name=name):
                data = payload()
                data[name] = '{}'
                self.assertTrue(self.check_data(data))

    def test_machine_role_and_identity_always_red(self):
        for name in ['publish-pipeline/auth-state/machine-role.json',
                     'publish-pipeline/auth-state/machine-identity.json',
                     'publish-pipeline/auth-manager/auth-state/fixture.json']:
            for backup in (False, True):
                with self.subTest(name=name, backup=backup):
                    data = payload()
                    data[name] = '{}'
                    self.assertTrue(self.check_data(data, backup=backup, profiles=backup))

    def test_duplicate_case_alias_and_traversal_red(self):
        for name in [REG, REG.upper(), REG.replace('/', '\\'),
                     'publish-pipeline/auth-manager/./enterprises.json', '../enterprises.json']:
            with self.subTest(name=name):
                self.assertTrue(self.check_data(payload(), extra=[(name, json.dumps(EMPTY))]))

    def test_old_dirty_package_and_forged_manifest_cli_red(self):
        for manifest in (None, '企业运行配置模式: 企业备份（--with-enterprises）', '企业运行配置模式: 空白通用包'):
            with self.subTest(manifest=manifest):
                data = payload()
                data[REG] = '{"list":["甲"],"active":"甲","portOffsets":{"甲":100}}'
                if manifest is None:
                    del data['打包清单.txt']
                else:
                    data['打包清单.txt'] = manifest
                rc, out = self.run_cli(data)
                self.assertEqual(rc, 1, out)
                self.assertIn('通用包企业注册表', out)

    def test_explicit_backup_only_and_credentials_still_forbidden(self):
        data = payload()
        data[REG] = '{"list":["甲"],"active":"甲","portOffsets":{"甲":100}}'
        data[SCOPE] = '{"甲":{"machine":"fixture"}}'
        data[CFG] = json.dumps(dict(CONFIG, portBand=1000, externalInstances=[{'port': 9000}]))
        data['publish-pipeline/customers/fixture.json'] = '{"enterprise":"甲"}'
        data['publish-pipeline/profiles/甲/'] = ''
        self.assertEqual(self.run_cli(data, '--with-enterprises')[0], 0)
        data['publish-pipeline/profiles/甲/demo/Cookies'] = 'fake-cookie'
        self.assertEqual(self.run_cli(data, '--with-enterprises')[0], 1)
        self.assertEqual(self.run_cli(data, '--with-enterprises', '--with-profiles')[0], 0)
        data['publish-pipeline/credentials.json'] = 'fake-secret'
        self.assertEqual(self.run_cli(data, '--with-enterprises', '--with-profiles')[0], 1)


    def test_files_sha_manifest_ok_and_tamper_red(self):
        # 1029 E2：逐文件 SHA256 清单；正常包绿，改一个字节后必须红。
        import hashlib
        meta = {'打包清单.txt', '恢复指引.txt', 'package-provenance.json',
                V.FILES_SHA_NAME, V.BOOTSTRAP_PS1_NAME, V.BOOTSTRAP_BAT_NAME}
        data = payload()
        rows = []
        for name, value in data.items():
            if name in meta or name.endswith('/'):
                continue
            raw = value if isinstance(value, (bytes, bytearray)) else str(value).encode()
            rows.append(hashlib.sha256(raw).hexdigest() + '  ' + name)
        data[V.FILES_SHA_NAME] = ('\n'.join(rows) + '\n').encode()
        rc, out = self.run_cli(data)
        self.assertEqual(rc, 0, out[-800:])
        self.assertIn('逐文件 SHA256', out)

        data['AGENTS.md'] = b'TAMPERED-AFTER-MANIFEST'
        rc, out = self.run_cli(data)
        self.assertEqual(rc, 1, out[-800:])
        self.assertIn('逐文件 SHA256 不匹配', out)


if __name__ == '__main__':
    unittest.main(verbosity=2)
