# -*- coding: utf-8 -*-
"""extract_full_package.ps1 正反例自测（改解压器或改受保护清单后必跑）。

用法: runtime\\python\\python.exe publish-pipeline\\scripts\\test_extract_full_package.py

为什么要有它（0916 用户要求「整体包解压到新电脑时，那边的知识库/企业配图/profiles 不受我这边打包解压影响」）：
  保护规则是「路径前缀列表 + 存在即跳过」，纯文本规则在批量分发里默认会被漏掉（0908 元规则），
  所以把可判定的部分全钉成断言——包含两个方向：该保的没被覆盖、该更新的确实更新了
  （只测前者的话，把解压器写成「什么都不解压」也能全绿）。
"""
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
WS = os.path.dirname(os.path.dirname(HERE))
PS1 = os.path.join(HERE, 'extract_full_package.ps1')

results = []

# 独立于解压器清单的正反夹具；根选题池（1214 起 geo-topics.json，旧名 enterprises.json）
# 不与授权名单混用，两个名字都必须在受保护清单里。
LIVE_PATHS = [
    'publish-pipeline/auth-manager/enterprises.json',
    'publish-pipeline/auth-manager/client-scope.json',
    'publish-pipeline/config.json',
    'publish-pipeline/customers/fixture.json',
    'publish-pipeline/customers/nested/fixture.json',
    'publish-pipeline/auth-state/machine-role.json',
    'publish-pipeline/auth-state/machine-identity.json',
    'geo-topics.json',
    'enterprises.json',
]


def check(name, cond, detail=''):
    results.append((name, bool(cond), detail))
    print(('  [PASS] ' if cond else '  [FAIL] ') + name + (('  —— ' + detail) if detail and not cond else ''))


def build_zip(path, unsafe=False):
    """合成一个「包」：受保护路径上放与目标机不同内容的同名文件，另加目标机没有的新文件。"""
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        # —— 受保护：知识库
        z.writestr('知识库/示例企业A知识库/01-百度百科模板.md', 'PACKAGE-VERSION')
        z.writestr('知识库/示例企业A知识库/only-in-package.md', 'PACKAGE-ONLY')
        # —— 受保护：企业配图
        z.writestr('企业配图/示例企业A/existing.png', b'PACKAGE-PNG')
        # —— 受保护：profiles（骨架=目录条目）+ 目标机真实 Cookie
        z.writestr('publish-pipeline/profiles/', '')
        z.writestr('publish-pipeline/profiles/示例企业A/', '')
        z.writestr('publish-pipeline/profiles/示例企业A/weixin/Default/Network/Cookies', 'PACKAGE-COOKIE')
        # —— 受保护：运行状态与凭据
        z.writestr('publish-pipeline/progress.json', 'PACKAGE-PROGRESS')
        z.writestr('publish-pipeline/credentials.json', 'PACKAGE-CREDS')
        z.writestr('publish-pipeline/example_b-batch-ledger.json', 'PACKAGE-LEDGER')
        z.writestr('publish-pipeline/daily-run-log.json', 'PACKAGE-RUNLOG')
        z.writestr('publish-pipeline/skip-days.json', 'PACKAGE-SKIPDAYS')
        z.writestr('cookies_playwright.json', 'PACKAGE-COOKIE-JAR')
        z.writestr('website_config.json', 'PACKAGE-SITE-CFG')
        z.writestr('产物库/文档/示例企业A-旧稿-20260901.md', 'PACKAGE-DOC')
        z.writestr('.workbuddy/memory/MEMORY.md', 'PACKAGE-MEMORY')
        for rel in LIVE_PATHS:
            z.writestr(rel, 'PACKAGE-LIVE-CONFIG')
        # —— 非受保护（代码层）：必须被覆盖/创建
        z.writestr('publish-pipeline/index.js', 'NEW-CODE')
        z.writestr('AGENTS.md', 'NEW-AGENTS')
        z.writestr('runtime/node/node.exe', b'MZ-fake-node')
        z.writestr('.workbuddy/skills/geo-article-generator/SKILL.md', 'NEW-SKILL')
        z.writestr('规范/测试.md', 'PACKAGE-CJK-NAME')      # 中文条目名 + UTF-8 标志
        z.writestr('解压整体包.bat', '@echo off\r\n')
        z.writestr('extract_full_package.ps1', 'PACKAGE-SELF-COPY')
        if unsafe:
            z.writestr('../evil.txt', 'EVIL')                # 路径穿越
            absolute_fixture = os.path.join(os.path.dirname(path), 'evil_abs.txt').replace('\\', '/')
            z.writestr(absolute_fixture, 'EVIL-ABS')          # 盘符绝对路径也只指向临时夹具
    return path


def seed_target(root):
    """目标机：已有一份自己维护的内容（与包内同名但内容不同）+ 只有目标机有的文件。"""
    def w(rel, data):
        p = os.path.join(root, rel.replace('/', os.sep))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        mode = 'wb' if isinstance(data, bytes) else 'w'
        with open(p, mode, **({} if isinstance(data, bytes) else {'encoding': 'utf-8'})) as f:
            f.write(data)
    w('知识库/示例企业A知识库/01-百度百科模板.md', 'TARGET-ORIGINAL')
    w('知识库/示例企业A知识库/target-only.md', 'TARGET-ONLY')
    w('企业配图/示例企业A/existing.png', b'TARGET-PNG')
    w('publish-pipeline/profiles/示例企业A/weixin/Default/Network/Cookies', 'TARGET-COOKIE')
    w('publish-pipeline/index.js', 'OLD-CODE')
    w('publish-pipeline/progress.json', '{"old":"breakpoint"}')
    w('publish-pipeline/credentials.json', '{"_说明":"target own creds"}')
    w('publish-pipeline/example_b-batch-ledger.json', '{"used":["01","02"]}')
    w('publish-pipeline/daily-run-log.json', '{"target":"own-run-ledger"}')
    w('publish-pipeline/skip-days.json', '{"target":"own-skip-days"}')
    w('cookies_playwright.json', '{"target":"cookie"}')
    w('website_config.json', '{"target":"site"}')
    w('产物库/文档/示例企业A-旧稿-20260901.md', 'TARGET-DOC')
    w('.workbuddy/memory/MEMORY.md', 'TARGET MEMORY')
    # 目标机自己那份解压器/启动器（多半是从上一个 zip 里拖出来的，版本可能更旧）
    w('extract_full_package.ps1', 'TARGET-EXTRACTOR')
    w('解压整体包.bat', 'TARGET-BAT')
    for rel in LIVE_PATHS:
        w(rel, 'TARGET-LIVE-CONFIG')
    w('publish-pipeline/customers/target-only.json', 'TARGET-ONLY-CUSTOMER')


def read(root, rel, binary=False):
    p = os.path.join(root, rel.replace('/', os.sep))
    if not os.path.isfile(p):
        return None
    with open(p, 'rb' if binary else 'r', **({} if binary else {'encoding': 'utf-8'})) as f:
        return f.read()


def build_alias_zip(path):
    """P0 1029 回归：受保护路径的别名写法（./、尾点、尾空格）必须整包拒绝。

    这些名字在 Windows 落盘时会被规范化成受保护文件本身；旧实现按字面名比对，
    保护规则全部不命中。
    """
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('publish-pipeline/index.js', 'NEW-CODE')  # 合法条目也不得落盘（整包拒绝）
        z.writestr('publish-pipeline/./enterprises.json', 'EVIL')
        z.writestr('publish-pipeline/auth-manager/enterprises.json.', 'EVIL')
        z.writestr('publish-pipeline/client-scope.json ', 'EVIL')
        z.writestr('./知识库/示例企业A知识库/01-百度百科模板.md', 'EVIL')
    return path


def run(zip_path, root, *extra):
    cmd = ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1,
           '-Zip', zip_path, '-Root', root] + list(extra)
    r = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', errors='replace')
    return r


def main():
    tmp = tempfile.mkdtemp(prefix='wsextract_')
    try:
        print('== 静态检查 ==')
        raw = open(PS1, 'rb').read()
        check('ps1 以 UTF-8 BOM 保存（无 BOM 时中文路径字面量会被 PS 5.1 按 ANSI 读成乱码、保护静默失效）',
              raw[:3] == b'\xef\xbb\xbf')
        text = raw.decode('utf-8-sig')
        # 受保护清单必须齐备——删掉任一条都要报红（这才是「受保护路径」可机器校验的部分）
        must_protect = ['知识库/', '企业配图/', '产物库/', '.workbuddy/memory/',
                        'publish-pipeline/profiles/', 'publish-pipeline/auth-state/',
                        'publish-pipeline/auth-manager/auth-state/', 'publish-pipeline/input/',
                        'publish-pipeline/out/', 'publish-pipeline/progress.json',
                        'publish-pipeline/daily-run-log.json', 'publish-pipeline/skip-days.json',
                        'publish-pipeline/example_b-batch-ledger.json', 'publish-pipeline/credentials.json',
                        'publish-pipeline/cred1.json', 'publish-pipeline/cred2.json',
                        'website_config.json', 'website_progress.json', 'company_config.json',
                        'geo-topics.json', 'enterprises.json', 'cookies*.json', '临时文件/', '_archive/']
        must_protect += LIVE_PATHS[:3] + ['publish-pipeline/customers/']
        lost = [m for m in must_protect if m not in text]
        check('受保护清单 %d 条齐备（含 cookies*.json 通配与自我覆盖保护）' % len(must_protect), not lost,
              '缺失: ' + ', '.join(lost))

        z = build_zip(os.path.join(tmp, 'pkg.zip'))
        zbad = build_zip(os.path.join(tmp, 'pkg-bad.zip'), unsafe=True)
        zalias = build_alias_zip(os.path.join(tmp, 'pkg-alias.zip'))

        # ---------- 主场景：默认（受保护路径保留目标机已有文件） ----------
        print('\n== 主场景: 默认解压（保护） ==')
        root = os.path.join(tmp, 't1')
        seed_target(root)
        r = run(z, root)
        check('退出码 0', r.returncode == 0, 'rc=%s\n%s' % (r.returncode, r.stdout[-800:]))
        check('重定向输出可干净 UTF-8 解码（否则 AI/自动化读到乱码，只能去翻日志）',
              '\ufffd' not in r.stdout and '[OK]   kept' in r.stdout, repr(r.stdout[:300]))
        leftovers = []
        for _dirpath, _dirnames, _filenames in os.walk(root):
            for _fn in _filenames:
                if '.extract-tmp-' in _fn or '.extract-bak-' in _fn:
                    leftovers.append(os.path.join(_dirpath, _fn))
        check('解压临时/备份件已清理（无 .extract-* 残留）', not leftovers, str(leftovers[:3]))

        kept = [('知识库/示例企业A知识库/01-百度百科模板.md', 'TARGET-ORIGINAL'),
                ('知识库/示例企业A知识库/target-only.md', 'TARGET-ONLY'),
                ('企业配图/示例企业A/existing.png', b'TARGET-PNG'),
                ('publish-pipeline/profiles/示例企业A/weixin/Default/Network/Cookies', 'TARGET-COOKIE'),
                ('publish-pipeline/progress.json', '{"old":"breakpoint"}'),
                ('publish-pipeline/credentials.json', '{"_说明":"target own creds"}'),
                ('publish-pipeline/example_b-batch-ledger.json', '{"used":["01","02"]}'),
                ('publish-pipeline/daily-run-log.json', '{"target":"own-run-ledger"}'),
                ('publish-pipeline/skip-days.json', '{"target":"own-skip-days"}'),
                ('cookies_playwright.json', '{"target":"cookie"}'),
                ('website_config.json', '{"target":"site"}'),
                ('产物库/文档/示例企业A-旧稿-20260901.md', 'TARGET-DOC'),
                ('.workbuddy/memory/MEMORY.md', 'TARGET MEMORY'),
                ('extract_full_package.ps1', 'TARGET-EXTRACTOR'),
                ('解压整体包.bat', 'TARGET-BAT')]
        kept += [(rel, 'TARGET-LIVE-CONFIG') for rel in LIVE_PATHS]
        kept.append(('publish-pipeline/customers/target-only.json', 'TARGET-ONLY-CUSTOMER'))
        for rel, want in kept:
            got = read(root, rel, binary=isinstance(want, bytes))
            check('保留目标机已有: ' + rel, got == want, 'got=%r want=%r' % (got, want))

        copied = [('知识库/示例企业A知识库/only-in-package.md', 'PACKAGE-ONLY'),
                  ('规范/测试.md', 'PACKAGE-CJK-NAME'),
                  ('AGENTS.md', 'NEW-AGENTS')]
        for rel, want in copied:
            got = read(root, rel)
            check('补齐目标机缺的文件（含中文条目名）: ' + rel, got == want, 'got=%r' % (got,))
        check('新建 runtime/node/node.exe',
              read(root, 'runtime/node/node.exe', binary=True) == b'MZ-fake-node')
        check('新建 profiles 骨架目录',
              os.path.isdir(os.path.join(root, 'publish-pipeline', 'profiles', '示例企业A')))
        check('代码层被覆盖: publish-pipeline/index.js',
              read(root, 'publish-pipeline/index.js') == 'NEW-CODE')
        check('代码层被覆盖: .workbuddy/skills/.../SKILL.md',
              read(root, '.workbuddy/skills/geo-article-generator/SKILL.md') == 'NEW-SKILL')

        rep = os.path.join(root, '临时文件')
        logs = [f for f in os.listdir(rep) if f.startswith('extract_full_package_')] if os.path.isdir(rep) else []
        check('写出 UTF-8 中文报告到 临时文件/', len(logs) == 1, 'logs=%r' % logs)
        if logs:
            body = open(os.path.join(rep, logs[0]), encoding='utf-8').read()
            check('报告含「保留目标机已有」计数与明细',
                  '保留目标机已有' in body and '知识库/示例企业A知识库/01-百度百科模板.md' in body)
            check('报告含下一步（恢复环境.bat）', '恢复环境.bat' in body)

        # 新目标缺的受保护文件仍需补齐，不能把「保护」误改成一律跳过。
        fresh = os.path.join(tmp, 'fresh')
        rf = run(z, fresh)
        check('新目标解压退出码 0', rf.returncode == 0)
        for rel in LIVE_PATHS:
            check('新目标补齐活配置: ' + rel, read(fresh, rel) == 'PACKAGE-LIVE-CONFIG')

        # 真正的空白运行配置 ZIP：新机即空，升级不能清掉目标机旧名单/配置/客户注册。
        blank = os.path.join(tmp, 'blank.zip')
        blank_files = {
            'publish-pipeline/auth-manager/enterprises.json': {'list': [], 'active': None, 'portOffsets': {}},
            'publish-pipeline/auth-manager/client-scope.json': {},
            'publish-pipeline/config.json': {'portBand': 0, 'recycleDisabledEnterprises': [],
                                             'recycleDisabledPairs': [], 'externalInstances': []},
        }
        with zipfile.ZipFile(blank, 'w') as bz:
            for rel, value in blank_files.items():
                bz.writestr(rel, json.dumps(value))
            bz.writestr('publish-pipeline/profiles/', '')
            bz.writestr('publish-pipeline/customers/', '')
            bz.writestr('publish-pipeline/index.js', 'BLANK-PACKAGE-CODE')
        blank_root = os.path.join(tmp, 'blank-target')
        check('空白 ZIP 新机解压成功', run(blank, blank_root).returncode == 0)
        for rel, value in blank_files.items():
            check('新机运行配置为空: ' + rel, json.loads(read(blank_root, rel)) == value)
        for folder in ('profiles', 'customers'):
            check('新机只有空骨架: ' + folder,
                  os.listdir(os.path.join(blank_root, 'publish-pipeline', folder)) == [])
        check('空白 ZIP 升级已有机器成功', run(blank, root).returncode == 0)
        for rel in LIVE_PATHS:
            check('升级不清旧活配置: ' + rel, read(root, rel) == 'TARGET-LIVE-CONFIG')
        check('升级不删目标机独有客户注册',
              read(root, 'publish-pipeline/customers/target-only.json') == 'TARGET-ONLY-CUSTOMER')
        check('升级空白包代码照常更新', read(root, 'publish-pipeline/index.js') == 'BLANK-PACKAGE-CODE')

        # ---------- --DryRun ----------
        print('\n== --DryRun：只试算不落盘 ==')
        root2 = os.path.join(tmp, 't2')
        seed_target(root2)
        r = run(z, root2, '-DryRun')
        before = sorted(os.path.relpath(os.path.join(dp, f), root2) for dp, _, fs in os.walk(root2) for f in fs)
        check('DryRun 退出码 0', r.returncode == 0, 'rc=%s' % r.returncode)
        check('DryRun 未新建任何文件', read(root2, 'runtime/node/node.exe') is None)
        check('DryRun 未覆盖代码文件', read(root2, 'publish-pipeline/index.js') == 'OLD-CODE')
        after = sorted(os.path.relpath(os.path.join(dp, f), root2) for dp, _, fs in os.walk(root2) for f in fs)
        check('DryRun 目标机文件清单零变化', before == after)

        # ---------- --Force ----------
        print('\n== --Force：覆盖一切（旧手工解压行为） ==')
        root3 = os.path.join(tmp, 't3')
        seed_target(root3)
        r = run(z, root3, '-Force')
        check('Force 退出码 0', r.returncode == 0, 'rc=%s' % r.returncode)
        check('Force 下知识库被包内版本覆盖', read(root3, '知识库/示例企业A知识库/01-百度百科模板.md') == 'PACKAGE-VERSION')
        check('Force 下 Cookie 被包内版本覆盖',
              read(root3, 'publish-pipeline/profiles/示例企业A/weixin/Default/Network/Cookies') == 'PACKAGE-COOKIE')

        for rel in LIVE_PATHS:
            check('显式 Force 仍能覆盖: ' + rel, read(root3, rel) == 'PACKAGE-LIVE-CONFIG')

        # ---------- --SkipContent ----------
        print('\n== --SkipContent：内容目录整个不碰 ==')
        root4 = os.path.join(tmp, 't4')
        seed_target(root4)
        r = run(z, root4, '-SkipContent')
        check('SkipContent 退出码 0', r.returncode == 0, 'rc=%s' % r.returncode)
        check('SkipContent 下知识库缺的文件也不补', read(root4, '知识库/示例企业A知识库/only-in-package.md') is None)
        check('SkipContent 下目标机知识库原样', read(root4, '知识库/示例企业A知识库/01-百度百科模板.md') == 'TARGET-ORIGINAL')
        check('SkipContent 下代码层照常更新', read(root4, 'publish-pipeline/index.js') == 'NEW-CODE')
        for rel in LIVE_PATHS:
            check('SkipContent 仍保护活配置: ' + rel, read(root4, rel) == 'TARGET-LIVE-CONFIG')

        # ---------- 路径穿越 ----------
        print('\n== 路径穿越/绝对路径/别名必须整包拒绝 ==')
        root5 = os.path.join(tmp, 't5')
        seed_target(root5)
        r = run(zbad, root5)
        out5 = (r.stdout or '') + (r.stderr or '')
        check('含非法条目时整包拒绝（退出码 5）', r.returncode == 5, 'rc=%s\n%s' % (r.returncode, out5[-600:]))
        check('拒绝时一个文件都没写（仍是目标机旧内容）', read(root5, 'publish-pipeline/index.js') == 'OLD-CODE')
        check('未写出 工作空间根之外（../evil.txt）', not os.path.exists(os.path.join(tmp, 'evil.txt')))
        absolute_fixture = os.path.join(tmp, 'evil_abs.txt').replace('\\', '/')
        check('未写出盘符绝对路径条目（临时夹具）', not os.path.exists(absolute_fixture))
        check('拒绝信息点名非法条目', '../evil.txt' in out5 and absolute_fixture in out5, out5[-400:])
        check('拒绝时不写目标工作空间报告', not os.path.isdir(os.path.join(root5, '临时文件')))

        # ---------- 受保护路径的别名写法（1029 P0） ----------
        print('\n== ./、尾点、尾空格别名不得绕过受保护清单 ==')
        root5b = os.path.join(tmp, 't5b')
        seed_target(root5b)
        os.makedirs(os.path.join(root5b, 'publish-pipeline', 'auth-manager'), exist_ok=True)
        with open(os.path.join(root5b, 'publish-pipeline', 'auth-manager', 'enterprises.json'), 'w', encoding='utf-8') as f:
            f.write('TARGET-ENTERPRISES')
        with open(os.path.join(root5b, 'publish-pipeline', 'client-scope.json'), 'w', encoding='utf-8') as f:
            f.write('TARGET-SCOPE')
        r = run(zalias, root5b)
        out5b = (r.stdout or '') + (r.stderr or '')
        check('别名条目整包拒绝（退出码 5）', r.returncode == 5, 'rc=%s\n%s' % (r.returncode, out5b[-600:]))
        check('合法条目也未被写入（无混合态）', read(root5b, 'publish-pipeline/index.js') == 'OLD-CODE')
        check('企业清单未被别名覆盖', read(root5b, 'publish-pipeline/auth-manager/enterprises.json') == 'TARGET-ENTERPRISES')
        check('跨机互斥表未被别名覆盖', read(root5b, 'publish-pipeline/client-scope.json') == 'TARGET-SCOPE')
        check('知识库未被 ./ 别名覆盖', read(root5b, '知识库/示例企业A知识库/01-百度百科模板.md') == 'TARGET-ORIGINAL')
        for needle in ('./知识库', 'enterprises.json.', 'client-scope.json '):
            check('拒绝信息点名别名: ' + needle, needle in out5b, out5b[-400:])
        # ---------- 只读目标文件：整包预检必须拒绝，不能留下混合态 ----------
        print('\n== 只读目标文件必须整包拒绝、零写盘 ==')
        root5c = os.path.join(tmp, 't5c')
        seed_target(root5c)
        ro = os.path.join(root5c, 'publish-pipeline', 'index.js')
        os.chmod(ro, stat.S_IREAD)
        try:
            r = run(z, root5c)
            out5c = (r.stdout or '') + (r.stderr or '')
            check('只读目标文件 -> 预检拒绝（退出码 7）', r.returncode == 7, 'rc=%s\n%s' % (r.returncode, out5c[-500:]))
            check('拒绝时零写盘（仍是目标机旧内容）', read(root5c, 'publish-pipeline/index.js') == 'OLD-CODE')
        finally:
            os.chmod(ro, stat.S_IWRITE | stat.S_IREAD)

        # ---------- 中途失败：事务日志必须回滚已写文件 ----------
        print('\n== 中途失败必须回滚，不能留混合态 ==')
        root5d = os.path.join(tmp, 't5d')
        seed_target(root5d)
        idx = os.path.join(root5d, 'publish-pipeline', 'index.js')
        os.remove(idx)
        os.makedirs(idx)   # 目标路径是目录 -> 解压该条目必失败
        r = run(z, root5d)
        out5d = (r.stdout or '') + (r.stderr or '')
        check('中途失败退出码 1', r.returncode == 1, 'rc=%s\n%s' % (r.returncode, out5d[-600:]))
        check('失败后已创建文件被回滚删除', not os.path.exists(os.path.join(root5d, 'AGENTS.md')))
        check('失败后先写入的受保护新文件也被回滚', not os.path.exists(os.path.join(root5d, '知识库', '示例企业A知识库', 'only-in-package.md')))
        check('失败信息说明已回滚', 'rolled back' in out5d, out5d[-400:])

        # ---------- 双击入口：解压整体包.bat + zip 自动发现 ----------
        # 这是用户的真实路径（把 zip 与引导件放一个目录 → 双击 bat，不传任何参数），
        # 所以 bat 的内容直接取自打包脚本（import 同一模块），保证被测的就是要发的那个。
        print('\n== 双击入口 解压整体包.bat（不传 -Zip，靠自动发现） ==')
        import make_full_package as mfp
        boot = os.path.join(tmp, 'boot')
        root6 = os.path.join(tmp, 't6')
        os.makedirs(boot, exist_ok=True)
        seed_target(root6)
        shutil.copy2(PS1, os.path.join(boot, mfp.BOOTSTRAP_PS1_NAME))
        bat_path = os.path.join(boot, mfp.BOOTSTRAP_BAT_NAME)
        with open(bat_path, 'wb') as f:
            f.write(mfp.BOOTSTRAP_BAT.encode('ascii'))
        # 包放在 bat 同级（=「只把 zip 与这对文件一起拷到目标机」的情形）
        pkg_in_boot = os.path.join(boot, 'WorkbuddyWorkSpace-V9.zip')
        shutil.copy2(z, pkg_in_boot)
        r6 = subprocess.run(['cmd', '/c', bat_path, '-Root', root6],
                            capture_output=True, text=True, encoding='utf-8', errors='replace')
        out6 = (r6.stdout or '') + (r6.stderr or '')
        check('双击入口退出码 0', r6.returncode == 0, 'rc=%s\n%s' % (r6.returncode, out6[-600:]))
        check('bat 自动找到同级 zip（未报 not found）', 'package zip not found' not in out6)
        check('双击路径下代码层被覆盖', read(root6, 'publish-pipeline/index.js') == 'NEW-CODE')
        check('双击路径下知识库原文件仍是目标机的',
              read(root6, '知识库/示例企业A知识库/01-百度百科模板.md') == 'TARGET-ORIGINAL')
        check('双击路径下 Cookie 仍是目标机的',
              read(root6, 'publish-pipeline/profiles/示例企业A/weixin/Default/Network/Cookies') == 'TARGET-COOKIE')
        # bat 缺 ps1 时的报错分支
        boot2 = os.path.join(tmp, 'boot2')
        os.makedirs(boot2, exist_ok=True)
        bat2 = os.path.join(boot2, mfp.BOOTSTRAP_BAT_NAME)
        with open(bat2, 'wb') as f:
            f.write(mfp.BOOTSTRAP_BAT.encode('ascii'))
        shutil.copy2(z, os.path.join(boot2, 'WorkbuddyWorkSpace-V9.zip'))
        r7 = subprocess.run(['cmd', '/c', bat2, '-Root', os.path.join(tmp, 't7')],
                            capture_output=True, text=True, encoding='utf-8', errors='replace')
        check('缺 ps1 时 bat 给出明确提示并退出码 2',
              r7.returncode == 2 and 'is missing next to this .bat' in ((r7.stdout or '') + (r7.stderr or '')),
              'rc=%s out=%r' % (r7.returncode, (r7.stdout or '')[:200]))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    check('临时夹具已清理', not os.path.exists(tmp))
    ng = [n for n, ok_, _ in results if not ok_]
    print('\n%d/%d 通过' % (len(results) - len(ng), len(results)))
    if ng:
        print('❌ 未通过:')
        for n in ng:
            print('  - ' + n)
        return 1
    print('✅ 全部通过（正反两向：该保的保住、代码层照常更新）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
