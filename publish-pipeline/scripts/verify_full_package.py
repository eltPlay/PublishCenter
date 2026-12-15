# -*- coding: utf-8 -*-
"""整体包交付前复验（V 序列 zip）。

用法：
    python scripts/verify_full_package.py <zip路径>
    python scripts/verify_full_package.py                  # 缺省取 工作空间根/导出整体包/ 里最新的 V*.zip
    python scripts/verify_full_package.py <zip> --with-enterprises  # 显式企业备份；不能交新客户
    # 若备份显式带 profiles，还须 --with-profiles；清单文字不能自动豁免空白企业检查。

校验项（每项独立判定，任一失败退出码 1）：
  1. zip 可读 + 全包 CRC（testzip）
  2. 中文条目全部带 UTF-8 标志（否则跨机解压乱码——0902 用 tar 打包踩过）
  3. 关键条目存在（runtime/chrome-win64/node_modules/playwright/授权中心/管线脚本 + 新增脚本）
  4. 运行状态未混入（临时文件/_archive/out/input/auth-state/progress.json）——0911 发现排除规则前缀 bug 后加的硬校验
  5. profiles 只有空骨架（无 Cookie 内容），跨机 DPAPI 本来也解不开
  6. 恢复指引.txt 带 LibreOffice 提醒（0911 起安装包不随包，新机需自行下载）
  7. 安全解压引导件（0916）：包根 extract_full_package.ps1 + 解压整体包.bat 都在，且包根 ps1 与仓库正本逐字节一致
  8. 恢复指引.txt 是「安全解压」版而不是旧的「把 zip 解压到 D:\」版（旧版会覆盖目标机已有的知识库/企业配图）
  9. 包里不许套包（0922）：无 发布更新包/ 导出整体包/ 条目，且全包无 .zip 条目（vendor 运行时资产除外）——
     整体包夹带一份更新包，会让目标机 apply_update_package.py 的自动选包静默回滚代码
"""

import argparse
import glob
import hashlib
import json
import os
import re
import sys
import zipfile

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

WS = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

BOOTSTRAP_PS1_NAME = "extract_full_package.ps1"
BOOTSTRAP_BAT_NAME = "解压整体包.bat"
BOOTSTRAP_PS1_SRC = os.path.join(WS, "publish-pipeline", "scripts", BOOTSTRAP_PS1_NAME)
FILES_SHA_NAME = "package-files.sha256"

KEYS = [
    "AGENTS.md", "package.json", "恢复环境.bat",
    "runtime/node/node.exe", "runtime/python/python.exe",
    "runtime/selfcheck.js", "runtime/setup-env.ps1",
    "runtime/libreoffice/program/soffice.com",
    "chrome-win64/chrome.exe",
    "publish-pipeline/index.js", "publish-pipeline/config.json",
    "publish-pipeline/scripts/tidy_workspace.py",
    "publish-pipeline/scripts/make_full_package.py",
    "publish-pipeline/node_modules/playwright/package.json",
    "node_modules/playwright/package.json",
    "publish-pipeline/profiles/",
    # 0916: 安全解压引导件（包根一对 + 仓库正本 + 测试脚本，目标机与开发机都能复核这条链路）
    BOOTSTRAP_PS1_NAME, BOOTSTRAP_BAT_NAME,
    "publish-pipeline/scripts/" + BOOTSTRAP_PS1_NAME,
    "publish-pipeline/scripts/test_extract_full_package.py",
    "恢复指引.txt",
]

# 必须不在包里的前缀（运行状态 / 归档 / 打包产物自身）
FORBIDDEN = [
    "临时文件/", "_archive/",
    "publish-pipeline/out/", "publish-pipeline/input/",
    "publish-pipeline/auth-manager/auth-state/", "publish-pipeline/auth-state/",
    "publish-pipeline/update-packages/", "publish-pipeline/_update-backup/",
    # 0916: 断点数据不随包（AGENTS.md 早有此条，但排除清单一直漏了它，包内其实带着 100+ 条已完成记录）
    "publish-pipeline/progress.json",
    "publish-pipeline/daily-run-log.json",
    "publish-pipeline/skip-days.json",
    # 1020: 官网选题去重账本（与 progress.json 同性质＝断点/运行状态）
    "website_progress.json",
    # 0916: 凭据类不随包（用户定）——明文密码/COS 凭据不该随分发包走
    "publish-pipeline/credentials.json",
    "publish-pipeline/cred1.json",
    "publish-pipeline/cred2.json",
    "publish-pipeline/sites/official-site/config.json",
    # 0920: GEO 后台各企业登录口令（从 skill 文档里抽出来集中到这一份本机文件，见 make_full_package 的同名排除）
    ".workbuddy/skills/geo-article-publish/references/geo_accounts.json",
    # 1118: 凭据排除补齐（与 make_full_package SKIP_FILES 同源同名）——顺企/示例企业F官网/快易播三份账密
    # 此前漏排随整体包走盘；一致性由 check_credential_exclusions.js 断言（selfcheck「1az」）。
    ".workbuddy/skills/geo-article-publish/references/kuaiyibo_account.json",
    ".workbuddy/skills/geo-article-publish/references/sq_accounts.json",
    ".workbuddy/skills/geo-article-publish/references/example_f_site_account.json",
    # 10-08 堵漏：根级活跃登录态不随包（V20 实测夹带 0929 的 GEO/bilibili cookie 被客户机带走；
    # make_full_package 已把 cookies*.json 摘出 ROOT_GLOBS，这里对已产出的包独立再拦一遍）
    "cookies_playwright.json",
    "cookies.json",
    # 0922: 包里不许套包——发布更新包/ 里的 PublishCenter-update-*.zip 会进包（make_full_package 此前
    # 把 发布更新包/ 列在 TOP_DIRS 里），而目标机 apply_update_package.py 不传路径时按 mtime 自动挑
    # 发布更新包/*.zip ⇒ 一次「整体部署」之后跑「更新发布中心」会默认选中那份陈年 bundle、静默回滚代码。
    # 导出整体包/ 是打包产物自身（把上一版整包再套进来），同理禁入。
    "发布更新包/", "导出整体包/",
]
# 包根不应出现的构建产物（发出去的是 zip，不该把 zip 自身/半成品再打进去）
FORBIDDEN_SUFFIX = (".zip.part",)
# 0922: 「包里不许套包」的第二道网——扫全部 *.zip 条目。vendor 运行时自带的数据资产压缩包
# （LibreOffice 的 images_colibre*.zip，是它的配置资源、不是"包"）按前缀放行，放行条数照实打印，
# 不静默放过；放行名单之外出现任何 .zip 一律判负（整体包 / 更新包 / 半成品整包）。
# 1112：Python 自带的 Tcl/Tk 标准库也以 .zip 随 runtime 分发（libtcl9.0.4.zip / libtk9.0.4.zip），
# 同属 vendor 运行时资产，不是"包"；不放行会让每个整体包恒红一条。
VENDOR_ZIP_PREFIXES = ("runtime/libreoffice/", "runtime/python/tcl/")


def knowledge_leaks(names):
    """通用包里不允许出现的企业知识库条目（1027 用户定）。

    只放行目录条目与「使用说明*」——正文、台账、证件图都属客户资料，跨机型迁移时
    会把别家的营业执照/专利号/询价送到另一台机器上。抽成函数是为了能单独测它
    （正反用例见 test_verify_full_package.py），别在 main() 里就地写一份。
    """
    return [n for n in names
            if n.startswith("知识库/") and not n.endswith("/")
            and not os.path.basename(n).startswith("使用说明")]



def enterprise_payload_problems(z, with_enterprises=False, with_profiles=False):
    """独立检查实际配置与条目，不 import 生成器，也不因 manifest 缺行/改字而跳过。"""
    issues = []
    if with_profiles and not with_enterprises:
        issues.append('--with-profiles requires --with-enterprises')
    names = z.namelist()
    canonical = [n.replace('\\', '/').casefold().rstrip('/') for n in names]
    if len(canonical) != len(set(canonical)):
        issues.append('ZIP duplicate/case-alias entries')
    for original, name in zip(names, canonical):
        if ('\\' in original or ':' in original or original.startswith('/')
                or any(p in ('', '.', '..') for p in original.rstrip('/').split('/'))):
            issues.append('ZIP unsafe/alias path: ' + original)
        if name.startswith(('publish-pipeline/auth-state', 'publish-pipeline/auth-manager/auth-state')):
            issues.append('本机角色/身份/授权状态混入: ' + original)
        if not with_enterprises:
            if name.startswith('publish-pipeline/customers/') and name.endswith('.json'):
                issues.append('通用包客户注册混入: ' + original)
            if name.startswith('publish-pipeline/profiles/'):
                issues.append('通用包企业 profile 子目录/内容混入: ' + original)
        elif not with_profiles and name.startswith('publish-pipeline/profiles/') and not original.endswith('/'):
            issues.append('未经 --with-profiles 授权的登录态: ' + original)

    # 1112：根三份活配置在通用包里必须是空白模板（1112 前原样带出示例企业A真实资料）。
    # 1214：根选题池 enterprises.json 已改名 geo-topics.json；两个名字都按选题池校验，
    # 老包/存量迁移包不因改名丢掉这道断言。
    if not with_enterprises:
        for root_json, field in (('geo-topics.json', None),
                                 ('enterprises.json', None),   # 1214 前的旧名，仅老包会遇到
                                 ('company_config.json', 'companyName'),
                                 ('website_config.json', 'enterprise')):
            try:
                rv = json.loads(z.read(root_json).decode('utf-8-sig'))
            except KeyError:
                continue        # 老包可以没有这份；有就必须是空白模板
            except ValueError as exc:
                issues.append('通用包根配置损坏 %s: %s' % (root_json, exc))
                continue
            if field is None:   # 选题池：空数组
                if rv != []:
                    issues.append('通用包 %s（选题池）必须为 []' % root_json)
            elif not isinstance(rv, dict) or rv.get(field):
                issues.append('通用包 %s.%s 必须为空' % (root_json, field))

    paths = ['publish-pipeline/auth-manager/enterprises.json',
             'publish-pipeline/auth-manager/client-scope.json', 'publish-pipeline/config.json']
    values = {}
    for path in paths:
        try:
            item = json.loads(z.read(path).decode('utf-8-sig'))
            if type(item) is not dict:
                raise ValueError('not a JSON object')
            values[path] = item
        except (KeyError, ValueError) as exc:
            issues.append('运行配置缺失/损坏 %s: %s' % (path, exc))
    if with_enterprises:
        return issues  # 仅调用者显式参数能选备份，manifest 无权豁免
    registry = values.get(paths[0])
    if registry is not None and (set(registry) != {'list', 'active', 'portOffsets'}
                                or registry.get('list') != [] or registry.get('active') is not None
                                or registry.get('portOffsets') != {}):
        issues.append('通用包企业注册表必须是 {list:[],active:null,portOffsets:{}}')
    if paths[1] in values and values[paths[1]]:
        issues.append('通用包 client-scope 必须为 {}')
    config = values.get(paths[2])
    if config is not None:
        if type(config.get('portBand')) is not int or config['portBand'] != 0:
            issues.append('通用包 config.portBand 必须为整数 0')
        for key in ['recycleDisabledEnterprises', 'recycleDisabledPairs', 'externalInstances']:
            if key not in config or config[key] != []:
                issues.append('通用包 config.%s 必须为 []' % key)
    return issues


def pick_zip():
    cands = []
    for _pat in ("WorkbuddyWorkSpace-V*.zip", "PublishCenter-V*.zip"):
        cands += glob.glob(os.path.join(WS, "导出整体包", _pat))
    if not cands:
        return None
    # 1029 E12：按 V 号取最高，mtime 只作同号 tie-break。旧实现按 mtime——把旧包回拷进来后
    # 复验会指向旧包，结论与真实最新包脱节。
    def _key(p):
        m = re.search(r'-V(\d+)\.zip$', os.path.basename(p), re.I)
        return (int(m.group(1)) if m else -1, os.path.getmtime(p))
    return max(cands, key=_key)


def main():
    ap = argparse.ArgumentParser(description='整体包独立复验，默认强验空白企业配置')
    ap.add_argument('zip', nargs='?')
    ap.add_argument('--with-enterprises', action='store_true', help='显式按同工作空间企业备份复验（非通用包）')
    ap.add_argument('--with-profiles', action='store_true', help='显式允许备份中的 profiles 内容，须配 --with-enterprises')
    args = ap.parse_args()
    if args.with_profiles and not args.with_enterprises:
        ap.error('--with-profiles requires --with-enterprises')
    path = args.zip or pick_zip()
    if not path or not os.path.isfile(path):
        print("用法: python scripts/verify_full_package.py <zip路径>（缺省找 导出整体包/ 里最新的）")
        return 2

    print("校验: %s" % path)
    print("大小: %.1f MB" % (os.path.getsize(path) / 1048576))
    problems = []

    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        nameset = set(names)
        print("条目数: %d" % len(names))
        enterprise_errors = enterprise_payload_problems(z, args.with_enterprises, args.with_profiles)
        problems.extend(enterprise_errors)
        if not enterprise_errors:
            print('企业运行配置复验通过：' + ('显式企业备份（不可当通用包交付）' if args.with_enterprises else '空白通用包'))

        if z.testzip() is None:
            print("✅ 全包 CRC 通过")
        else:
            problems.append("CRC 校验失败（包损坏，重打）")

        # 1029 E2：逐文件 SHA256 清单（新包才有；旧包跳过并明说，不假装验过）
        if FILES_SHA_NAME in nameset:
            try:
                rows = {}
                bad_lines = []
                for line in z.read(FILES_SHA_NAME).decode("utf-8").splitlines():
                    if not line.strip():
                        continue
                    m = re.match(r"^([0-9a-f]{64})  (.+)$", line)
                    if not m:
                        bad_lines.append(line[:80])
                        continue
                    rows[m.group(2)] = m.group(1)
                if bad_lines:
                    problems.append("逐文件 SHA256 清单有非法行: %s" % bad_lines[:3])
                meta = {"打包清单.txt", "恢复指引.txt", "package-provenance.json",
                        FILES_SHA_NAME, BOOTSTRAP_PS1_NAME, BOOTSTRAP_BAT_NAME}
                zfiles = {n for n in names if not n.endswith("/") and n not in meta}
                missing = sorted(zfiles - set(rows))
                extra = sorted(set(rows) - zfiles)
                if missing:
                    problems.append("逐文件 SHA256 清单漏列 %d 个文件: %s" % (len(missing), missing[:3]))
                if extra:
                    problems.append("逐文件 SHA256 清单列了包里没有的文件: %s" % extra[:3])
                mismatched = []
                for rel, digest in rows.items():
                    if rel not in nameset:
                        continue
                    h = hashlib.sha256()
                    with z.open(rel) as f:
                        for chunk in iter(lambda: f.read(1 << 20), b""):
                            h.update(chunk)
                    if h.hexdigest() != digest:
                        mismatched.append(rel)
                if mismatched:
                    problems.append("逐文件 SHA256 不匹配 %d 个: %s" % (len(mismatched), mismatched[:3]))
                elif not missing and not extra:
                    print("✅ 逐文件 SHA256: %d 条全部匹配" % len(rows))
            except Exception as e:
                problems.append("逐文件 SHA256 清单不可读: %s" % e)
        else:
            print("ℹ 旧包无 %s（跳过逐文件 hash 复验；新包必须带）" % FILES_SHA_NAME)

        non_ascii = [n for n in names if not all(ord(c) < 128 for c in n)]
        bad = [n for n in non_ascii if not (z.getinfo(n).flag_bits & 0x800)]
        if bad:
            problems.append("中文条目缺 UTF-8 标志 %d 个（跨机解压会乱码）: %s" % (len(bad), bad[:3]))
        else:
            print("✅ 中文名 UTF-8 标志: %d/%d 全部带标志" % (len(non_ascii), len(non_ascii)))

        miss = [k for k in KEYS if k not in nameset]
        if miss:
            problems.extend("关键条目缺失: " + k for k in miss)
        else:
            print("✅ 关键条目 %d 项齐全" % len(KEYS))

        leak = []
        for f in FORBIDDEN:
            hit = [n for n in names if n.startswith(f)]
            if hit:
                leak.append((f, hit[:3], len(hit)))
        if leak:
            for f, sample, cnt in leak:
                problems.append("运行状态混入包内 %s（%d 条，如 %s）" % (f, cnt, sample))
        else:
            print("✅ 运行状态与凭据未混入（临时文件/_archive/out/input/auth-state、progress.json、credentials.json、cred1/2.json、站点 config.json）")

        prof = [n for n in names if n.startswith("publish-pipeline/profiles/")]
        if prof and args.with_enterprises and args.with_profiles:
            print('profiles：调用者显式允许同机备份内容（其他凭据仍禁止）')
        elif prof and all(n.endswith("/") for n in prof):
            print("✅ profiles 为空骨架（%d 个目录条目，无 Cookie 内容）" % len(prof))
        elif not prof:
            problems.append("profiles 骨架条目缺失（新机授权时平台子目录要自动重建，骨架不能少）")
        else:
            bad_p = [n for n in prof if not n.endswith("/")][:3]
            problems.append("profiles 带了内容文件: %s" % bad_p)

        # 1020：通用包内容面（认打包清单里的模式行；老包没有这行就跳过，不误判）
        man_txt = z.read("打包清单.txt").decode("utf-8", "replace") if "打包清单.txt" in nameset else ""
        if "企业图片/产物图片: 未包含" in man_txt:
            c_img = [n for n in names if n.startswith("企业配图/")
                     and n.lower().endswith((".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"))]
            c_pic = [n for n in names if n.startswith("产物库/图片/") and not n.endswith("/")]
            if c_img or c_pic:
                problems.append("通用包混入图片: 企业配图 %d / 产物库图片 %d（如 %s）"
                                % (len(c_img), len(c_pic), (c_img + c_pic)[:3]))
            else:
                print("✅ 通用包内容面: 无企业配图图片本体、产物库\\图片 仅空骨架")
            # 1112：文档面与配图附属件面 —— 通用包只留功能框架
            c_doc = [n for n in names
                     if n.startswith("产物库/文档/") and not n.endswith("/")
                     and not n.startswith("产物库/文档/Agent记忆库/")]
            if c_doc:
                problems.append("通用包混入企业业务文档 %d 条（如 %s）"
                                % (len(c_doc), c_doc[:3]))
            else:
                print("✅ 通用包文档面: 产物库/文档 仅 Agent记忆库")
            c_orig = [n for n in names if n.startswith("企业配图/") and not n.endswith("/")
                      and os.path.basename(n) not in ("使用说明.md", "配图标签.json")]
            if c_orig:
                problems.append("通用包混入企业配图附属件 %d 条（如 %s）"
                                % (len(c_orig), c_orig[:3]))
            else:
                print("✅ 通用包配图面: 企业配图 仅 使用说明.md 与 配图标签.json")

        # 1027：知识库面——通用包里只允许目录骨架与「使用说明」；正文与证件图属跨客户泄露面。
        # 认打包清单里的模式行，老包没有这行就跳过，不误判。判据抽在 knowledge_leaks()，可单测。
        if "企业知识库: 未包含" in man_txt:
            kb_bad = knowledge_leaks(names)
            if kb_bad:
                problems.append("通用包混入企业知识库内容 %d 条（如 %s）" % (len(kb_bad), kb_bad[:3]))
            else:
                print("✅ 通用包知识库面: 只有目录骨架与使用说明，无企业正文/证件图")

        if "恢复指引.txt" in nameset:
            g = z.read("恢复指引.txt").decode("utf-8", "replace")
            if "LibreOffice" in g and "0xC0000142" in g:
                print("✅ 恢复指引含 LibreOffice 与新机自下载提醒")
            else:
                problems.append("恢复指引.txt 缺 LibreOffice 提醒（build_guide() 被改坏？）")
            # 0916: 第 1 步必须是「安全解压」，且要点名引导件与保护语义；退回旧版（直接解压）
            # 会覆盖目标机已有的 知识库/企业配图，这条断言就是防那次回退
            need = [BOOTSTRAP_PS1_NAME, BOOTSTRAP_BAT_NAME, "安全解压", "-DryRun",
                    "保留", "代码/运行时/依赖", "progress.json",
                    # 1102: 先落地再解压（防 U 盘中途掉线把目标目录解成混合态）＋
                    # 新机不建暂存位（出包机角色，只有用户要求时才做）
                    "第 0 步", "混合态", "暂存位", "usb_full_refresh"]
            miss_g = [k for k in need if k not in g]
            if miss_g:
                problems.append("恢复指引.txt 不是「安全解压」版，缺: " + "、".join(miss_g))
            else:
                print("✅ 恢复指引是安全解压版（含引导件/保护语义/断点不随包说明）")
        else:
            problems.append("恢复指引.txt 缺失")

        # 0916: 安全解压引导件——包根那份必须与仓库正本逐字节一致（防两份规则各说各话）
        if BOOTSTRAP_PS1_NAME in nameset:
            root_ps1 = z.read(BOOTSTRAP_PS1_NAME)
            src = None
            if os.path.isfile(BOOTSTRAP_PS1_SRC):
                with open(BOOTSTRAP_PS1_SRC, "rb") as source:
                    src = source.read()
            if not root_ps1.startswith(b"\xef\xbb\xbf"):
                problems.append("%s 缺 UTF-8 BOM（PS 5.1 会把中文路径字面量读成乱码、保护静默失效）" % BOOTSTRAP_PS1_NAME)
            elif src is None:
                problems.append("仓库正本 %s 不存在，无法比对" % BOOTSTRAP_PS1_SRC)
            elif root_ps1 != src:
                problems.append("包根 %s 与仓库正本不一致（引导件漂开）" % BOOTSTRAP_PS1_NAME)
            else:
                print("✅ 安全解压引导件：包根 == 仓库正本（%d 字节，BOM 齐备）" % len(root_ps1))
        if BOOTSTRAP_BAT_NAME in nameset:
            bat = z.read(BOOTSTRAP_BAT_NAME)
            non_ascii_bat = [b for b in bat if b > 127]
            if non_ascii_bat:
                problems.append("%s 含非 ASCII 字节（cmd 按 OEM 代码页读 .bat，中文会随代码页乱码）" % BOOTSTRAP_BAT_NAME)
            elif b"-ExecutionPolicy Bypass -File" not in bat:
                problems.append("%s 未调用 powershell -File 引导件（双击入口坏）" % BOOTSTRAP_BAT_NAME)
            else:
                print("✅ 双击入口 %s：ASCII-only + 调起 ps1" % BOOTSTRAP_BAT_NAME)

        half = [n for n in names if '.zip.part' in n]
        if half:
            problems.append("半成品临时文件混入包内: %s" % half[:3])
        else:
            print("✅ 无 .zip.part 半成品混入")

        # 0922: 包里不许套包（整体包 / 更新包）。全部 .zip 条目扫一遍，只放行 vendor 运行时资产。
        zips = [n for n in names if n.lower().endswith(".zip")]
        vendor = [n for n in zips if n.replace("\\", "/").startswith(VENDOR_ZIP_PREFIXES)]
        pkg_zips = [n for n in zips if n not in vendor]
        if pkg_zips:
            problems.append("包内嵌入了另一个包（.zip）%d 个: %s —— 目标机 apply_update_package.py "
                            "自动选包会挑中它并静默回滚代码，重打整体包" % (len(pkg_zips), pkg_zips[:3]))
        else:
            print("✅ 包内无嵌入包（vendor 运行时资产 zip %d 个已放行: %s）"
                  % (len(vendor), VENDOR_ZIP_PREFIXES[0]))

    print("")
    if problems:
        print("❌ 复验未通过:")
        for p in problems:
            print("  - " + p)
        return 1
    print("✅ 复验全项通过，" + ("仅限同工作空间企业备份。" if args.with_enterprises else "空白运行企业配置可交付。"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
