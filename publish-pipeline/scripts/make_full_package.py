# -*- coding: utf-8 -*-
"""
make_full_package.py —— 工作空间整体迁移包（V 序列，目标机零下载）

用法（在 publish-pipeline/scripts/ 下）:
  python scripts/make_full_package.py                    # 默认「通用包」: 不带 profiles 登录态、不带企业图片（跨机迁移推荐）
  python scripts/make_full_package.py --with-enterprises # 显式同工作空间迁移：保留企业运行配置（不带凭据）
  python scripts/make_full_package.py --with-enterprises --with-profiles # 同机备份：另行显式携带 profiles
  python scripts/make_full_package.py --with-content     # 完整快照: 带上 企业配图 的图片本体与 产物库\图片
  python scripts/make_full_package.py --store            # store 无压缩（构建/新机解压都快、体积与 deflate 相近；1012 增，U盘单大文件顺序传输推荐）
  python scripts/make_full_package.py --out <目录>        # 自定义输出目录（默认 工作空间根/导出整体包/）
  python scripts/make_full_package.py --out E:\\xxx --version 4   # 显式指定 V 号（缺省按磁盘现存自动递增；
                                                 #   跨机分发过旧包但本机已清时，自动取号会重复发同一个号）
  python scripts/make_full_package.py --no-notes          # 不顺手导《注意事项.docx》
  python scripts/make_full_package.py --notes-no-e-copy   # 导 docx 但不往暂存迁移目录放副本（预演/测试打包用；1013 起该副本位＝暂存位交付物根，随 `publishcenter.backupPath` 反推（1016 布局＝<介质根>/workspace），U 盘改人工批量传）

零下载设计（0907 定）:
  runtime/  便携 Node 24.22.3 + 便携 Python 3.14.10（含 docx/matplotlib/PIL）+ 离线 wheels 兜底
  chrome-win64/  便携 Chrome for Testing
  两处 node_modules（根 + publish-pipeline）  唯一 npm 第三方依赖 playwright@1.62.1
  → 目标机解压后只需: 双击 恢复环境.bat（注册 PATH + 自检）→ 9876 逐平台重新授权 → start-auth-manager.bat

profiles 处理: 通用包只写 profiles/，不写企业子目录；--with-enterprises 才保留企业空骨架。
  --with-profiles 必须同时指定 --with-enterprises，且仍不放行任何其他凭据/运行状态。
  通用包在 ZIP 写入时生成空企业注册表/空 client-scope，并清空 config 的本机偏移/回收例外/外部实例。
  这是空白运行企业配置，不是全仓客户资料脱敏（根 geo-topics.json 是选题池（旧名 enterprises.json），1112 起通用包里置空白数组，源文件不动）。

排除: _archive/（已下线归档）、临时文件/、publish-pipeline/{out,input,update-packages,_update-backup,
  auth-manager/auth-state}（运行状态一律不打包）、progress.json（断点，AGENTS.md 已定不随包）、
  发布更新包/ 与 导出整体包/（**包里不许套包**，0922 定，见 NEVER_PACKAGE_TOPS 的注释）、
  __pycache__/ *.log *.bak .tmp*、.workbuddy/tmp
  1020 起默认「通用包」还排: 企业配图/<企业>/ 的图片本体（保留 使用说明.md、配图标签.json、_原件/ 客户原件）、
  产物库/图片/（只留空目录骨架）、根级 website_progress.json（官网选题账本，属运行状态）——要连图带走加 --with-content。

安全解压（0916 用户定）: 包根带 extract_full_package.ps1 + 解压整体包.bat（同一份还写一份到 zip 同级目录）。
  ⚠ 直接解压（资源管理器拖拽 / Expand-Archive）会把包内同名文件盖到目标机上——本机的 知识库/企业配图
  会盖掉目标机自己维护的那份，cookies*.json 这类活配置同理（目标机不是空白机时，"解压"不该等于"回滚对方内容"）。
  引导件按「受保护路径上目标机已存在则保留、只补齐缺的；代码/运行时照常覆盖」解压，正反例自测见
  scripts/test_extract_full_package.py（正反两向；断言数跑一次看打印，别照文档手抄）。新机解压前还没有 Python，所以引导件必须是 PowerShell。

输出: <工作空间>/导出整体包/PublishCenter-V<N>.zip（--out 可改；V 号全局取号，V1/V2 为历史手工包）
  同目录另有 extract_full_package.ps1 与 解压整体包.bat（双击即安全解压，不必先开 zip）
校验: 条目数对账 / 中文条目 UTF-8 标志 / 全包 CRC（testzip）/ 关键条目抽查 / profiles 骨架核对
"""
import glob
import json
import os
import sys
import zipfile
import datetime
import atexit
import time
import hashlib

# 被其他进程管道捕获 stdout 时（如 9876 服务端 spawn），Windows 默认走 GBK，
# ✅/⚠ 等字符会直接 UnicodeEncodeError 崩掉打包——统一自适配为 UTF-8（控制台直跑不受影响）
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

WS = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # 工作空间根
PIPE = os.path.join(WS, 'publish-pipeline')
LEDGER = os.path.join(PIPE, 'full-package-versions.json')   # 取号账本（包被移走后仍记得发过哪个号）
# 1017：包内容锚点（git HEAD + base 指纹）。同目录直接 import，与 wrapup.py→gen_release 同一做法。
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import package_provenance                                                    # noqa: E402

TOP_DIRS = [
    'runtime', 'chrome-win64', 'publish-pipeline', 'node_modules',
    '企业配图', '知识库',
    '产物库', '.workbuddy',
    # 0915: AGENTS.md 拆册后的参考册目录（长细则）。必须随包——AGENTS.md 里指着它，
    # 缺了的话目标机会「规则有指针、正文读不到」。与 AGENTS.md 同待遇（只在整体包里，不进增量包）。
    '规范',
    # 0916: 长期工具脚本的持久存放处。原先这些脚本散在 `临时文件\`，而本脚本明确排除那个目录
    # ——于是「AGENTS.md / 规范册 / SKILL.md 里指着的脚本」换机后就消失了（规则还在、脚本没了）。
    # 凡是规则文档引用到的可复用脚本一律放这里，必须随包（只在整体包里，与 规范/ 同待遇）。
    '工具脚本',
]
# 0922: 绝不进包的顶层目录（「包里不许再套一个包」）。
# 为什么单列一条：`发布更新包/` 里躺着 PublishCenter-update-<版本>-r<N>.zip，而目标机的
# `apply_update_package.py` 在**不传路径**时按 mtime 自动挑 `发布更新包/*.zip`——整体包里带上
# 一份陈年更新包，等于让目标机「首次部署」后跑「更新发布中心」时默认选中那份 bundle，把代码
# **静默回滚**到打包那天（不报错、不提示，只有版本号悄悄变小）。它此前一直在 TOP_DIRS 里，
# 每次整体包都在夹带。`导出整体包/` 是打包产物自身（往哪儿写由 --out 决定），同理禁入——
# 一旦它成为某台的打包目录，就会把上一次的整包再套一层打进来。
NEVER_PACKAGE_TOPS = {'发布更新包', '导出整体包'}
ROOT_FILES = ['AGENTS.md', '恢复环境.bat', 'package.json', 'package-lock.json',
              # 0929 补：客户机要 git init 记账，根级正本此前一个都没随包走——
              # .gitignore 缺了＝客户机 git add -A 把 runtime/chrome/node_modules 全吞进仓（实测风险）；
              # CHANGELOG.md 让目标机能核对「代码版本 vs 台账」。⚠ VERSION.json 不在表里：
              # 正本在 publish-pipeline/VERSION.json（随 publish-pipeline 目录遍历入包，V19 实测已在）。
              '.gitignore', 'CHANGELOG.md']
# 10-08 堵漏：'cookies*.json' 原在列表里＝根级活跃登录态（geo.example.com + bilibili）原样入包，
# V20 实测夹带 cookies_playwright.json 9 条被客户机整机带走。登录态一律由目标机本机制取
# （GEO 跑 geo_login.js），不随任何分发包走——与 0916「凭据类排除出包」定夺同性质。
ROOT_GLOBS = ['website_config.json', 'company_config.json', 'geo-topics.json']
# 1020：website_progress.json 已从 ROOT_GLOBS 摘出（官网选题去重账本＝运行状态，见 SKIP_FILES 里的说明）。

# 各顶层目录内的跳过规则（目录名级；全局另加 __pycache__/*.log/*.bak/.tmp*）
SKIP_BY_TOP = {
    'publish-pipeline': {'update-packages', '_update-backup', 'out', 'input'},
    '.workbuddy': {'tmp'},
}
SKIP_ANY = {'__pycache__'}
# 运行状态文件（相对顶层目录的前缀，目录分隔符一律 /）
SKIP_PREFIXES = {
    # 1119：hub/node_modules 是未提交 Phase 0 WIP 的依赖树（含 thread-stream 测试用 .zip 与
    # 指向工作空间根的 junction）；hub 其余文件由 --clean-base 按未跟踪剔除，这里只挡依赖树。
    'publish-pipeline': {'auth-manager/auth-state/', 'auth-state/', 'hub/node_modules/'},
    # 1119：Phase 2 的 PostgreSQL 运行时（889 MB / 21k 文件）尚未被任何生产脚本引用，
    # 且 pgAdmin 自带 python313.zip 会被旧版 verify_full_package 判「包内套包」。Phase 2 落地前
    # 不进通用包；落地时连同 verifier 的 VENDOR_ZIP_PREFIXES 一起放行。
    # 1126：清单正本搬到 package_provenance.PACK_SKIP_PREFIXES——现算指纹也在那里排，
    #       两处各写一份时实测差 21k 件、9c 永远报「该重打」。
    'runtime': set(package_provenance.PACK_SKIP_PREFIXES['runtime']),
}
# 单文件级排除（相对工作空间根，/ 分隔）—— 0914：示例企业A官网发文配置里存着站点后台密码，
# 不随任何分发包出去（目标机要跑这套，自己在本地新建这份配置，别靠整体包带）。
# 0916 追加 progress.json：断点数据（哪个 item 已发过）按 AGENTS.md 就是"不随包"，此前它其实一直在包里
# （SKIP_FILES 没列它、SKIP_BY_TOP 只管目录，verify_full_package 的 FORBIDDEN 也没覆盖到）——
# 到了目标机会让管线以为一批活儿已经做完、静默跳过。
# 1119：vendor 运行时自带的资产 zip 不是「包」，不能按「包内不许套包」剪掉。
# 与 verify_full_package.py 的 VENDOR_ZIP_PREFIXES 保持同一份语义（两处都改才生效）。
VENDOR_ZIP_PREFIXES = ('runtime/libreoffice/', 'runtime/python/tcl/')
SKIP_FILES = {'publish-pipeline/sites/official-site/config.json',
              'publish-pipeline/progress.json',
              # 0929：guard 当日台账（哪天跑过什么）是公司机的运行态——打进整体包＝客户机一出厂
              # 就"继承"公司机当天已完成记录，06:00 闸直接拦_today_的示例企业D批（0929 实测踩中）。
              'publish-pipeline/daily-run-log.json',
              'publish-pipeline/skip-days.json',
              # 0916 用户定「凭据类排除出包」：credentials.json 存着百家号/网易号/开源中国的账号密码
              # （lib/login.js 的密码登录 fallback），cred1/cred2.json 是网易号的 COS 凭据——
              # **明文密码不该随分发包走**。代价可控：loadCredentials() 读不到就返回 {}，
              # ensureLogin() 见 mine 为空直接走 qrLogin 扫码，目标机行为=逐平台人工授权（本来就是常规路径）；
              # 目标机想用密码登录就在本地新建这份文件。
              'publish-pipeline/credentials.json',
              'publish-pipeline/cred1.json',
              'publish-pipeline/cred2.json',
              # 0920：GEO 后台各企业登录口令。此前它散在 skill 的 references/example_a.md、example_b.md、
              # scripts/geo_login.js 与 规范/ 册里（**既进 git 又进包**），现统一到这一份本机文件；
              # 文档里只留指针。目标机要跑这条链，照 geo_login.js 的 ENTERPRISES 名单本地补写这份文件即可。
              '.workbuddy/skills/geo-article-publish/references/geo_accounts.json',
              # 1118：凭据排除清单补齐——sq_accounts（1110 顺企账密）与 ouyasi_site_account（示例企业F官网
              # 后台口令）此前一直漏排、随整体包走盘；kuaiyibo（1118 快易播口令）录入当天审计抓到。
              # 三份与 geo_accounts 同性质＝本机凭据，不随任何分发包走（0916 用户定）。
              # 客户机要跑对应链路：热修通道定向下发（ouyasi_site_account）或本地照录入脚本补写。
              # 与 .gitignore/热修名单的一致性由 check_credential_exclusions.js 断言（selfcheck「1az」）。
              '.workbuddy/skills/geo-article-publish/references/kuaiyibo_account.json',
              '.workbuddy/skills/geo-article-publish/references/sq_accounts.json',
              '.workbuddy/skills/geo-article-publish/references/example_f_site_account.json',
              # 1020：官网内容「跨批选题去重账本」与 progress.json 同性质（运行状态/断点）。带进包会让
              # 目标机把开发机用过的选题当成已用过、静默跳题（0929 daily-run-log 同款事故）。
              'website_progress.json'}


# 1020 用户定「整体包默认更通用」：企业配图的图片本体（约 484MB）与 产物库\图片 属客户/本机专属内容，
# 不再默认塞进整体包；企业配图另有 mirror_assets_to_usb.ps1 的独立镜像通道（U 盘 asset-mirror）。
# 保留不排：企业配图\使用说明.md、各企业 配图标签.json、_原件\（客户提供的 PDF/PPT/Word 原件，不可再生）。
# 同机整体备份 / 要把图一起带走时加 --with-content（回到 1020 之前的全量行为）。
CONTENT_IMAGE_EXTS = ('.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp')
CONTENT_IMAGE_TOPS = {'企业配图'}
# 1027（用户定）：企业知识库默认也不进通用包。
# 为什么：① 迁移到新机的客户不一样，别家的营业执照/专利号/询价全是跨客户泄露面；
#   ② 发布管线运行时不读知识库（grep 过 publish-pipeline，零引用），只有写稿期用得到 ⇒ 不带不影响跑批；
#   ③ 正本在 git + U 盘裸仓，包里不带≠丢了。
# 保留：知识库/ 与每家子目录的空骨架 + 根级「使用说明-知识库按客户下发.md」（告诉目标机怎么取）。
KNOWLEDGE_TOP = '知识库'
KNOWLEDGE_KEEP = {'使用说明-知识库按客户下发.md'}
CONTENT_SKIP_PREFIXES = {'产物库': {'图片/'}}

# 1112（用户定）：通用包只留功能框架 —— 企业业务内容不进包。
# 产物库/文档 只放行 Agent记忆库（规则与记忆正本，随整体包走）；历史成稿、批次记录、
# 会话交接、归档留底的正本在 git 与 U 盘裸仓，包里不带≠丢了。
CONTENT_DOC_KEEP_DIRS = {'Agent记忆库'}
# 企业配图只留这两类：目录总说明与各企业配图标签。
# 客户原件（_原件/ 下的 PDF/Word/Excel 资料表与知识库）、PPT 素材、改名映射表全是企业资料。
CONTENT_IMG_KEEP_NAMES = {'使用说明.md', '配图标签.json'}

# 1112：根目录三份活配置在通用包里写成空白模板。
# 1112 前它们只被收进包、从未被置空，示例企业A的真实公司资料/选题池/官网绑定随通用包外流
# （packageMode 却写 generic，声明与事实不符）。
ROOT_ENTERPRISE_TEMPLATES = {
    'geo-topics.json': [],                       # 官网选题池：空数组
    'company_config.json': {                      # 推广文章生成的公司信息：只留字段骨架
        'backendUrl': 'https://geo.example.com/wsy_geo/admin/index.php?m=geo&a=article',
        'companyName': '',
        'companyShortName': '',
        'officialWebsite': '',
        'geoWebsite': '',
        'companyIntro': '',
    },
    'website_config.json': {                      # 官网内容创建：不绑定任何企业
        'backendBaseUrl': 'https://geo.example.com/wsy_geo/admin/',
        'websiteName': '',
        'enterprise': '',
        'imageDir': '企业配图/<企业名>',
        'selectorsPath': '',
        'kbDir': '知识库/<企业名>',
        'recommendHome': True,
        '_enterpriseNote': '企业名，须与 auth-manager/enterprises.json 的 list 同名；缺省时脚本退回用 imageDir 目录名推。',
        '_note': 'imageDir/kbDir 按相对工作空间根解析；本文件随整体包分发，通用包里是空模板，目标机按自己客户填。',
    },
}

# 包根级「安全解压」引导件（0916 定）——正本在 scripts/ 下，包根这份是它的副本，
# 保证"包里那份 == 仓库那份"（verify_full_package.py 会逐字节比对，防两份漂开）。
BOOTSTRAP_PS1 = os.path.join(PIPE, 'scripts', 'extract_full_package.ps1')
BOOTSTRAP_PS1_NAME = 'extract_full_package.ps1'
BOOTSTRAP_BAT_NAME = '解压整体包.bat'
# 1029 E2：逐文件 SHA256 清单（目标机独立复验每个条目，不只看条目数）。
FILES_SHA_NAME = 'package-files.sha256'
# ⚠ 本 bat 刻意全 ASCII：cmd 按控制台代码页(OEM/ANSI)读 .bat 字节，写中文会随代码页变乱码
#    （同根目录 恢复环境.bat 的约定）；中文文件名只出现在"被调用"的 ps1 路径里，由 %~dp0 拼接，不写死。
BOOTSTRAP_BAT = (
    '@echo off\r\n'
    'rem ===============================================================\r\n'
    'rem  PublishCenter full package - SAFE extractor launcher\r\n'
    'rem  SAFE = files that ALREADY EXIST on this machine under protected\r\n'
    'rem  paths (knowledge bases, enterprise images, profiles/login state,\r\n'
    'rem  progress ledgers, credentials) are KEPT, not overwritten.\r\n'
    'rem  Code / runtime / dependencies are updated as usual.\r\n'
    'rem  Plain extraction (Explorer drag / Expand-Archive) does NOT do this.\r\n'
    'rem  ASCII-only on purpose: cmd reads .bat bytes in the OEM codepage.\r\n'
    'rem ===============================================================\r\n'
    'setlocal\r\n'
    'set "PS1=%~dp0extract_full_package.ps1"\r\n'
    'if not exist "%PS1%" (\r\n'
    '  echo [NG] extract_full_package.ps1 is missing next to this .bat\r\n'
    '  echo      Open the zip, drag extract_full_package.ps1 and this .bat out, then run this again.\r\n'
    '  echo.\r\n'
    '  ping -n 9 127.0.0.1 >nul\r\n'
    '  exit /b 2\r\n'
    ')\r\n'
    'powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*\r\n'
    'set RC=%ERRORLEVEL%\r\n'
    'echo.\r\n'
    'echo ---------------------------------------------------------------\r\n'
    'echo ExitCode=%RC%   Full report path is printed above (see the [INFO] report line).\r\n'
    'echo Next: double-click the restore-env .bat in the workspace root, then start-auth-manager.bat.\r\n'
    'ping -n 5 127.0.0.1 >nul\r\n'
    'exit /b %RC%\r\n'
)


def is_ascii(s):
    return all(ord(c) < 128 for c in s)


def read_ledger():
    """已发出的最大 V 号（取号账本）。

    ⚠ 光扫目录不够：包发给别人后本机常已清空（0911 打 V4 时全盘搜不到任何 PublishCenter-V*.zip，
    但 V3 早发出去了）——只按「磁盘现存」取号会把用过的号再发一遍，甚至回退到 V3。
    """
    try:
        with open(LEDGER, encoding='utf-8') as f:
            return int(json.load(f).get('last_issued', 0))
    except Exception:
        return 0


def write_ledger(vtag):
    # 1027：先算号再开文件——`open('w')` 之后 `int(vtag...)` 抛错会把账本截成 0 字节（实测过一次，
    # 取号记录整份丢光，只能从 git 取回）。改成「算完 → 写临时件 → 原子替换」，任何一步失败原账本都不动。
    try:
        num = int(vtag.lstrip('Vv'))
    except ValueError:
        print('⚠ 取号账本未写入：%s 不是纯数字版本号' % vtag)
        return
    payload = {'last_issued': num,
               'at': datetime.datetime.now().isoformat(timespec='seconds')}
    tmp = LEDGER + '.tmp'
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(tmp, LEDGER)
    except OSError as e:
        print('⚠ 取号账本写入失败（下次自动取号可能重号，届时手动 --version）:', e)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def next_version(outdir):
    """V 号全局递增：取「扫描结果」与「取号账本」的较大值，避免两条打包路径撞车/版本回退"""
    import re
    mx = max(2, read_ledger())  # V1/V2 为历史手工包
    for d in {outdir, os.path.join(WS, '导出整体包')}:
        for pat in ('WorkbuddyWorkSpace-V*.zip', 'PublishCenter-V*.zip'):
            for f in glob.glob(os.path.join(d, pat)):
                m = re.search(r'(?:WorkbuddyWorkSpace|PublishCenter)-V(\d+)\.zip$', os.path.basename(f))
                if m:
                    mx = max(mx, int(m.group(1)))
    return 'V%d' % (mx + 1)


def is_reparse_point(path):
    """Windows 联接/符号链接判定。

    1119 实测：`publish-pipeline/hub/node_modules/workbuddy-workspace` 是指向工作空间根的
    junction，`os.walk` 把 junction 当普通目录递归 ⇒ V48 包被吹到 247k 条目 / 31 GB，
    还把递归副本里的根级活配置（如 geo-topics.json）带进空白通用包自检。这里用 lstat 的
    FILE_ATTRIBUTE_REPARSE_POINT 拦住目录与文件，别靠 os.path.islink（Windows 上它不认 junction）。
    """
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if getattr(st, 'st_file_attributes', 0) & 0x400:  # FILE_ATTRIBUTE_REPARSE_POINT
        return True
    return os.path.islink(path)


def collect(with_profiles, with_content=False, with_knowledge=False, with_enterprises=False):
    """返回 (文件相对路径列表, 空目录相对路径列表)，相对路径一律 / 分隔

    with_content=False（默认）= 通用包：企业配图只留说明/标签/_原件，产物库跳过 图片/。
    with_knowledge=False（默认）= 通用包不带企业知识库正文/图片，只写 知识库/ 与每家子目录骨架 + 根级使用说明。
    """
    if with_profiles and not with_enterprises:
        raise ValueError('--with-profiles 必须同时指定 --with-enterprises（同工作空间备份）')
    files, empty_dirs = [], ['publish-pipeline/profiles']
    skipped_zips = []
    if not with_enterprises:
        empty_dirs.append('publish-pipeline/customers')
    for top in TOP_DIRS:
        if top in NEVER_PACKAGE_TOPS:
            # 防回归：万一有人把 发布更新包/ 或 导出整体包/ 又写回 TOP_DIRS（0916 那次就是这么夹带的），
            # 这里直接跳过并出声——不能让「包里套包」静默回来。
            print('⛔ 顶层目录在禁打名单内，跳过（包里不许套包）:', top)
            continue
        base = os.path.join(WS, top)
        if not os.path.isdir(base):
            print('⚠ 跳过不存在的顶层目录:', top)
            continue
        skip_names = SKIP_ANY | SKIP_BY_TOP.get(top, set())
        # ⚠ 必须拼上 top 再比：rel_root 是「相对工作空间根」的路径（如 publish-pipeline\auth-manager\auth-state），
        #   而 SKIP_PREFIXES 里存的是「相对顶层目录」的路径（auth-manager/auth-state/）——
        #   少拼 top 会让这条排除规则永不命中（0911 打 V4 时实测：授权状态 *.json 被静默打进包）。
        #   末尾补分隔符是防「只匹配子目录、漏掉目录本身」。
        prefixes = set(SKIP_PREFIXES.get(top, ()))
        if top == 'publish-pipeline' and not with_enterprises:
            prefixes.add('customers/')
        if not with_content:
            prefixes |= CONTENT_SKIP_PREFIXES.get(top, set())
        skip_prefixes = tuple(os.path.join(top, p.replace('/', os.sep))
                              for p in prefixes)
        for root, dirs, names in os.walk(base):
            rel_root = os.path.relpath(root, WS)
            # 1119：先剪掉联接/重解析点，再走任何业务过滤——否则 junction 会让整棵树自我递归。
            pruned = [d for d in dirs if is_reparse_point(os.path.join(root, d))]
            if pruned:
                sample = ', '.join(os.path.relpath(os.path.join(root, d), WS) for d in pruned[:3])
                print('⛔ 跳过联接/重解析点（防递归）:', sample + (' …' if len(pruned) > 3 else ''))
            dirs[:] = [d for d in dirs if d not in pruned]
            # 1112：通用包只留功能框架。产物库/文档 只放行 Agent记忆库 子树，其余业务成稿/
            # 批次记录/会话交接/归档留底一律剔，子目录写成空骨架（目标机自己的产物照常落这里）；
            # 产物库/网站 是企业官网产物，同样只留骨架。
            if not with_content and top == '产物库':
                rel_doc = rel_root.replace('\\', '/')
                if rel_doc == '产物库/文档':
                    empty_dirs.append('产物库/文档')
                    for d in dirs:
                        if d not in CONTENT_DOC_KEEP_DIRS:
                            empty_dirs.append('产物库/文档/' + d)
                    dirs[:] = [d for d in dirs if d in CONTENT_DOC_KEEP_DIRS]
                    names = []          # 文档根下散落的企业文件一律剔
                elif rel_doc == '产物库/网站':
                    empty_dirs.append('产物库/网站')
                    dirs[:] = []
                    continue
            if skip_prefixes and (rel_root + os.sep).startswith(skip_prefixes):
                # 通用包跳过 产物库/图片/ 时仍写它的空目录骨架（目标机自己的产图照常落这里）
                if not with_content and top in CONTENT_SKIP_PREFIXES:
                    empty_dirs.append(rel_root.replace('\\', '/'))
                dirs[:] = []
                continue
            # 1027：企业知识库默认只留骨架（正文与证件图不进通用包）。做法同 profiles：
            #   在 知识库/ 这一层记下自身与每家子目录的空目录条目，再掐断递归，只放行根级使用说明。
            if top == KNOWLEDGE_TOP and not with_knowledge:
                rel_norm = rel_root.replace('\\', '/')
                if rel_norm == KNOWLEDGE_TOP:
                    empty_dirs.append(KNOWLEDGE_TOP)
                    for d in dirs:
                        empty_dirs.append(KNOWLEDGE_TOP + '/' + d)
                    for n in names:
                        if n in KNOWLEDGE_KEEP:
                            files.append(os.path.relpath(os.path.join(root, n), WS).replace('\\', '/'))
                    dirs[:] = []
                    continue
            # 通用包：企业配图每个企业目录都写一条骨架（图片被排掉后目录本身不能消失）
            if top in CONTENT_IMAGE_TOPS and not with_content and rel_root == top:
                for d in dirs:
                    empty_dirs.append((top + '/' + d).replace('\\', '/'))
            # profiles：通用包只写根骨架；显式企业备份才保留企业子目录，均不隐式带 Cookie。
            if top == 'publish-pipeline' and not with_profiles:
                rel_norm = rel_root.replace('\\', '/')
                if rel_norm == 'publish-pipeline/profiles':
                    empty_dirs.append('publish-pipeline/profiles')
                    if with_enterprises:
                        for d in dirs:
                            empty_dirs.append('publish-pipeline/profiles/' + d)
                    dirs[:] = []          # 不带 Cookie 内容
                    continue
            dirs[:] = [d for d in dirs if d not in skip_names and not d.startswith('.tmp')]
            for n in names:
                if is_reparse_point(os.path.join(root, n)):
                    continue  # 联接/符号链接文件也别打；目标机解压时不该出现指向别处的条目
                if n.lower().endswith('.zip'):
                    # 1119：整体包里再套 .zip ⇒ 目标机 apply_update_package.py 不传路径时按 mtime
                    # 自动挑 *.zip，会挑中测试夹具/嵌入包并静默回滚代码。verify_full_package 也拦这条；
                    # vendor 运行时资产（LibreOffice/Tcl/PostgreSQL 自带 Python）按前缀放行。
                    rel_zip = os.path.relpath(os.path.join(root, n), WS).replace('\\', '/')
                    if not rel_zip.startswith(VENDOR_ZIP_PREFIXES):
                        skipped_zips.append(rel_zip)
                        continue
                if n.endswith(('.log', '.bak')) or n.startswith('.tmp'):
                    continue
                # 1112：通用包企业配图只留 使用说明.md 与各企业 配图标签.json。
                # 图片本体、客户原件、PPT 素材、改名映射表都不进包。
                if not with_content and top in CONTENT_IMAGE_TOPS:
                    if n not in CONTENT_IMG_KEEP_NAMES:
                        continue
                rel_file = os.path.relpath(os.path.join(root, n), WS).replace('\\', '/')
                if rel_file in SKIP_FILES:
                    continue
                if not with_enterprises and rel_file in ENTERPRISE_JSON_PATHS:
                    continue  # 下面补虚拟条目；绝不复制源注册表/范围
                files.append(rel_file)
            if not dirs and not names and rel_root != top:
                empty_dirs.append(rel_root.replace('\\', '/'))
    if skipped_zips:
        print('⛔ 跳过包内嵌套 .zip %d 个（目标机自动选包会误挑）: %s%s'
              % (len(skipped_zips), ', '.join(skipped_zips[:3]),
                 ' …' if len(skipped_zips) > 3 else ''))
    for n in ROOT_FILES:
        p = os.path.join(WS, n)
        if os.path.isfile(p):
            files.append(n.replace('\\', '/'))
        else:
            print('⚠ 跳过不存在的根文件:', n)
    for pat in ROOT_GLOBS:
        for p in glob.glob(os.path.join(WS, pat)):
            files.append(os.path.relpath(p, WS).replace('\\', '/'))
    if not with_enterprises:
        files.extend(ENTERPRISE_JSON_PATHS)
    return sorted(set(files)), sorted(set(empty_dirs))


# ZIP 内的运行配置路径，与根 geo-topics.json（选题池，旧名 enterprises.json）不是同一物。
ENTERPRISE_JSON_PATHS = (
    'publish-pipeline/auth-manager/enterprises.json',
    'publish-pipeline/auth-manager/client-scope.json',
    'publish-pipeline/config.json',
)


def package_overrides(with_enterprises=False, clean_subs=None):
    """只返回待写 ZIP 的字节；不建源配置暂存、不修改/还原磁盘正本。

    1119：`--clean-base` 的 HEAD 替换与「通用包空白企业配置」撞车——clean_subs 里的
    geo-topics.json / auth-manager/enterprises.json 相关空白模板会把非空真表覆盖回来。现在以 clean_subs 的 HEAD 字节为底，
    再统一置空白；空白配置永远最后落盘。
    """
    if with_enterprises:
        return {}
    raw = (clean_subs or {}).get(ENTERPRISE_JSON_PATHS[2])
    if raw is not None:
        config = json.loads(raw.decode('utf-8-sig'))
    else:
        with open(os.path.join(WS, ENTERPRISE_JSON_PATHS[2]), encoding='utf-8-sig') as f:
            config = json.load(f)
    if not isinstance(config, dict):
        raise ValueError('publish-pipeline/config.json 必须是 JSON 对象')
    config.update(portBand=0, recycleDisabledEnterprises=[], recycleDisabledPairs=[], externalInstances=[])
    values = ({'list': [], 'active': None, 'portOffsets': {}}, {}, config)
    merged = {name: (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
              for name, value in zip(ENTERPRISE_JSON_PATHS, values)}
    # 1112：根目录三份活配置同样置空白模板（此前只收集不改写，企业真实资料随包外流）。
    for name, value in ROOT_ENTERPRISE_TEMPLATES.items():
        merged[name] = (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
    return merged


def write_payload(z, files, empty_dirs, with_enterprises=False, clean_subs=None, clean_excl=None):
    """生产与夹具共用同一写入路径；关键配置读失败不能按「消失文件」跳过。"""
    overrides = {}
    # 1112 --clean-base: HEAD bytes win over the dirty working tree. Merging into
    # `overrides` also makes build_manifest size them from the bytes we really wrote.
    if clean_subs:
        overrides.update(clean_subs)
    # 1119：再落空白企业配置（不是反过来）——通用包里 enterprises/client-scope 必须为空，
    # 不能被 clean_subs 的 HEAD 真表覆盖；config 则以 HEAD 为底再清本机偏移。
    overrides.update(package_overrides(with_enterprises, clean_subs))
    clean_excl = clean_excl or set()
    written, vanished = [], []
    for rel in files:
        if rel in clean_excl:
            continue
        try:
            if rel in overrides:
                z.writestr(rel, overrides[rel])
            else:
                z.write(os.path.join(WS, rel), rel)
            written.append(rel)
        except OSError:
            if rel in ENTERPRISE_JSON_PATHS:
                raise
            vanished.append(rel)
    for d in empty_dirs:
        z.writestr(d + '/', '')
    return written, vanished, overrides


def build_files_sha256(z, written):
    """对**已写进 zip** 的每个 payload 流式计算 sha256，返回清单文本。

    1029 E2：旧清单只有顶层文件数与体积，目标机复验无法证明「每个文件就是打包时那份」。
    这里按 zip 实际字节算（不是回读源文件），重打包/传输损坏都能在 verify 阶段逐条抓到。
    """
    lines = []
    for rel in sorted(written):
        h = hashlib.sha256()
        with z.open(rel) as f:
            for chunk in iter(lambda: f.read(1 << 20), b''):
                h.update(chunk)
        lines.append('%s  %s' % (h.hexdigest(), rel))
    return '\n'.join(lines) + '\n'


def enterprise_payload_problems(z, with_enterprises=False, with_profiles=False):
    """生成器自检：查实际 ZIP，不读清单开关；独立验包器另有独立实现。"""
    errors, seen = [], set()
    if with_profiles and not with_enterprises:
        errors.append('--with-profiles requires --with-enterprises')
    for name in z.namelist():
        norm = name.replace('\\', '/').lower().rstrip('/')
        if norm in seen or name.startswith('/') or ':' in name or any(
                part in ('', '.', '..') for part in name.rstrip('/').split('/')) or '\\' in name:
            errors.append('ZIP duplicate/unsafe path: ' + name)
        seen.add(norm)
        if norm.startswith(('publish-pipeline/auth-state', 'publish-pipeline/auth-manager/auth-state')):
            errors.append('本机角色/身份/授权状态混入: ' + name)
        if not with_enterprises:
            if norm.startswith('publish-pipeline/customers/') and norm.endswith('.json'):
                errors.append('通用包客户注册混入: ' + name)
            if norm.startswith('publish-pipeline/profiles/'):
                errors.append('通用包企业 profile 子目录/内容混入: ' + name)
        elif not with_profiles and norm.startswith('publish-pipeline/profiles/') and not name.endswith('/'):
            errors.append('未经 --with-profiles 授权的登录态: ' + name)
    for name in ENTERPRISE_JSON_PATHS:
        try:
            value = json.loads(z.read(name).decode('utf-8-sig'))
            if not isinstance(value, dict):
                raise ValueError('必须是对象')
        except (KeyError, ValueError) as e:
            errors.append('运行配置缺失/损坏 %s: %s' % (name, e))
            continue
        if with_enterprises:
            continue
        if name.endswith('/enterprises.json') and value != {'list': [], 'active': None, 'portOffsets': {}}:
            errors.append('通用包企业注册表不为空或 schema 错误')
        if name.endswith('/client-scope.json') and value != {}:
            errors.append('通用包 client-scope 必须为 {}')
        if name == 'publish-pipeline/config.json':
            if type(value.get('portBand')) is not int or value['portBand'] != 0:
                errors.append('通用包 portBand 必须为整数 0')
            for key in ('recycleDisabledEnterprises', 'recycleDisabledPairs', 'externalInstances'):
                if value.get(key) != []:
                    errors.append('通用包 config.%s 必须为 []' % key)
    return errors


def clean_base_plan(files, ws=None):
    """1112: build a clean, self-consistent payload from HEAD.

    Returns (substitutions, exclusions, info):
      substitutions[rel] = HEAD blob bytes for tracked files with uncommitted edits
      exclusions          = untracked files collect() would otherwise have packed
    Nothing on disk is touched -- parallel sessions keep writing while we pack.
    `ws` is injectable so the fixture can use a throwaway repo.
    """
    import io
    import subprocess
    ws = ws or WS

    def git(args, timeout=60):
        try:
            return subprocess.run(['git', '-c', 'core.quotePath=false'] + args,
                                  cwd=ws, capture_output=True, timeout=timeout)
        except Exception:
            return None

    tracked = set()
    r = git(['ls-files', '-z'])
    if r is not None and r.returncode == 0:
        tracked = set(x.decode('utf-8', 'replace').replace('\\', '/')
                      for x in r.stdout.split(b'\0') if x)
    dirty, untracked = set(), set()
    s = git(['status', '--porcelain', '-z', '--untracked-files=all'])
    if s is not None and s.returncode == 0:
        for item in s.stdout.split(b'\0'):
            if not item or len(item) < 4:
                continue
            code = item[:2].decode('ascii', 'replace')
            path = item[3:].decode('utf-8', 'replace').replace('\\', '/')
            if '?' in code:
                untracked.add(path)
            else:
                dirty.add(path)          # M / A / D / R / C -- all treated as dirty

    fset = set(files)
    subs, failed = {}, []
    for rel in sorted((dirty & tracked) & fset):
        b = git(['show', 'HEAD:' + rel])
        if b is None or b.returncode != 0:
            failed.append(rel)           # e.g. staged-new with no HEAD blob
            continue
        subs[rel] = b.stdout
    excl = sorted(untracked & fset)
    head = None
    rh = git(['rev-parse', 'HEAD'])
    if rh is not None and rh.returncode == 0:
        head = rh.stdout.decode('utf-8', 'replace').strip()
    info = {
        'enabled': True,
        'baseCommit': head,
        'substitutedFiles': sorted(subs),
        'excludedUntracked': excl,
        'substitutionsFailed': failed,
        'note': ('1112: this package is byte-consistent with baseCommit. Files listed in '
                 'substitutedFiles were taken from HEAD (uncommitted edits in the building '
                 'workspace were NOT packed); excludedUntracked never entered git and was dropped. '
                 'No further reconciliation is needed on the target machine.'),
    }
    return subs, set(excl), info


def build_manifest(files, empty_dirs, with_profiles, vtag, prov=None, with_content=False, with_knowledge=False, with_enterprises=False, overrides=None):
    stats = {}
    for rel in files:
        t = rel.split('/', 1)[0] if '/' in rel else '(根文件)'
        s, c = stats.get(t, (0, 0))
        size = len(overrides[rel]) if overrides and rel in overrides else os.path.getsize(os.path.join(WS, rel))
        stats[t] = (s + size, c + 1)
    lines = [
        'WorkbuddyWorkSpace %s 整体迁移包（目标机零下载）' % vtag,
        '打包时间: %s' % datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        '企业运行配置模式: %s' % ('企业备份（--with-enterprises；仅同工作空间迁移，非新客户通用包）' if with_enterprises else '空白通用包（空企业/范围/客户注册；portBand=0、回收例外与外部实例为空）'),
        '资料边界: 空白运行企业配置 + 根三份活配置已置空白模板；产物库仅留 Agent记忆库，企业配图仅留说明与标签，客户文档/原件不进通用包。',
        'profiles 登录态: %s' % ('已包含（--with-enterprises --with-profiles，仅同机备份）' if with_profiles else ('未包含（企业空骨架）' if with_enterprises else '未包含（仅 profiles/，无企业子目录）')),
        '本机角色/身份/授权状态: auth-state/ 一律不带；凭据排除不因备份模式放宽。',
        '企业图片/产物图片: %s' % ('已包含（--with-content，完整快照）' if with_content else '未包含（通用包默认；企业配图只带 使用说明/配图标签，产物库只带 文档/Agent记忆库）'),
        '企业知识库: %s' % ('已包含（--with-knowledge，完整快照）' if with_knowledge else '未包含（通用包默认；知识库/ 只留目录骨架与使用说明，正文与证件图按客户单独下发）'),
        '零下载依赖: runtime/(便携 Node+Python+Git+LibreOffice+pandoc+wheels) + chrome-win64/ + 两处 node_modules(playwright 1.62.1)',
        '-' * 60,
    ]
    if prov:
        # 1017：人读的清单也要能自证新旧——「包比仓旧几笔」以前只能靠人记，于是只能靠重打消焦虑
        lines.append('包内容锚点: git HEAD=%s｜分支=%s｜仓内 VERSION=%s'
                     % (prov.get('gitHead') or '(无 .git)', prov.get('gitBranch') or '?',
                        prov.get('repoVersion') or '?'))
        lines.append('             base 指纹=%s（%s 个运行时文件）｜未提交 %s 项'
                     % (prov.get('baseFingerprint'), prov.get('baseFileCount'),
                        prov.get('worktreeDirty')))
        if prov.get('basePayloadFingerprint'):
            lines.append('             重底座指纹=%s（%s 个文件；排除随增量包走的 runtime 文本件）'
                         % (prov.get('basePayloadFingerprint'), prov.get('basePayloadFileCount')))
        lines.append('             判据：重底座指纹未变且只差文本几笔 ⇒ 走 git/增量包，不必重打整体包')
    for t in sorted(stats, key=lambda x: -stats[x][0]):
        s, c = stats[t]
        lines.append('%-22s %8d 文件  %10.1f MB' % (t, c, s / 1048576))
    lines += ['-' * 60, '空目录条目 %d 个（含 profiles 骨架）' % len(empty_dirs)]
    return '\n'.join(lines)


def build_guide(with_enterprises=False, with_profiles=False):
    return '\n'.join([
        '# WorkbuddyWorkSpace 整体迁移包 —— 目标机恢复指引（零下载）',
        '',
        '本包类型：**整体迁移包**（新电脑首次部署 / 整机迁移 / 系统重装）。',
        '  ⚠ 已部署机器只更新代码请改用增量包 PublishCenter-update-<版本>.zip + apply_update_package.py；',
        '    拿本包当补丁、或把增量包拖进解压器，两边工具都会拒收（包内自带 package-kind.json / 打包清单.txt 判据）。',
        ('本包模式：企业备份（--with-enterprises），只用于同工作空间迁移。' if with_enterprises else
         '本包模式：空白通用包。新机 ZIP 已是空企业/范围/客户注册，不靠首次启动删除旧名单。'),
        '默认安全解压保留目标机已有 auth-manager/enterprises.json、config.json、client-scope.json、customers/；升级不删旧企业。',
        '这里只净化运行企业配置；通用包已把根三份活配置写成空白模板、产物库仅留 Agent记忆库、企业配图仅留说明与标签。',
        '给目标机 WorkBuddy/AI 的一句话:',
        '  首次部署后说「新机初始化发布中心」；日常检查说「自检发布中心环境」。',
        '  （若本文件/AGENTS.md 缺失，AI 可直接按下方步骤执行。）',
        '',
        '⚠ 第 0 步（比解压更早，且不可省）：先把本 zip 整份拷到本机，再从本机的副本解压。',
        '  U 盘会中途掉线/接触不良；直接从盘上解压，断在中途时目标目录是一个无法判断进度的',
        '  混合态（哪些已解、哪些还缺，事后没有清单能告诉你）。拷到本机再解，断的是可重来的一步。',
        '  拷完先校验，对上了才解压: Get-FileHash <zip> -Algorithm SHA256',
        '  与 迁移交接清单.json 的 fullPackage.sha256 比对；落地目录用 D:\\迁移落地',
        '  （别用临时目录，Windows 清理会删）。整份拷可续：断了重拷整份再校验，不要"看着像就解"。',
        '本机角色：新机＝纯消费者。不要在这台机上建「暂存位」(D:\\Agent工作软件迁移) 或跑',
        '  usb_full_refresh.ps1 —— 那是出包机的角色（要本机源目录、持有打版权，还会反向改写介质）；',
        '  只有用户明确要求"这台以后也负责出包"时才做，且先读 规范/发布打包与迁移.md。',
        '',
        '⚠⚠ 第 1 步不要用「资源管理器拖拽 / Expand-Archive」直接解压 —— 直接解压会用包内同名文件',
        '   覆盖目标机上已有的 知识库/、企业配图/、产物库/、cookies*.json 等；目标机不是空白机时，',
        '   这等于把对方自己维护的内容回滚成开发机那份。用包内自带的「安全解压」引导件：',
        '   · 目标机已有 Windows PowerShell（解压前还没有 Python，所以引导件是 .ps1）;',
        '   · 默认行为 = 受保护路径上【目标机已存在的文件一律保留】、只补齐目标机缺的；',
        '     代码/运行时/依赖（runtime/ chrome-win64/ node_modules/ 管线代码）照常覆盖更新;',
        '   · 受保护清单见 extract_full_package.ps1 顶部注释；--Force 覆盖一切（旧手工解压行为），',
        '     --SkipContent 则连目标机缺的内容文件也不补（知识库/企业配图/产物库整个不碰）;',
        '   · 中文明细报告写到 <工作空间>\\临时文件\\extract_full_package_<时间戳>.log（控制台中文在 cmd 里会乱码，看报告）',
        '',
        '人工/AI 步骤:',
        '1. 解压（二选一，都走安全解压）:',
        '   a) 只把 zip（与同目录的 解压整体包.bat / extract_full_package.ps1）放到目标机 → 双击 解压整体包.bat;',
        '   b) 只传了 zip → 先在资源管理器里打开 zip、把 extract_full_package.ps1 与 解压整体包.bat 两个文件拖到',
        '      zip 旁边，再双击 解压整体包.bat（别把整包先解出来）;',
        '   命令行等价写法:',
        '     powershell -NoProfile -ExecutionPolicy Bypass -File extract_full_package.ps1 -Zip <zip> -Root D:\\path\\to\\workspace',
        '   先试算不落盘: 加 -DryRun（打印 新建/覆盖/保留 三类数量）;',
        '   ⚠ 目标目录必须是 D:\\path\\to\\workspace（管线内有少数按约定路径的硬编码；非约定路径脚本会告警）;',
        '2. 双击 D:\\path\\to\\workspace\\恢复环境.bat —— 自动把 runtime\\node、runtime\\python、runtime\\git\\cmd 注册进用户 PATH（幂等、PowerShell SetEnvironmentVariable，不用 setx）并跑全项自检;',
        '   也可手动: powershell -NoProfile -ExecutionPolicy Bypass -File D:\\path\\to\\workspace\\runtime\\setup-env.ps1',
        '   自检有红项时: 缺 Python 包用 runtime\\wheels 离线装: runtime\\python\\python.exe -m pip install --no-index --find-links runtime\\wheels python-docx matplotlib pillow',
        '                 playwright 缺失: 两份 node_modules（根 与 publish-pipeline/）内容相同，从另一份整目录拷贝;',
        '3. 双击 publish-pipeline\\start-auth-manager.bat 启动授权中心，浏览器开 http://127.0.0.1:9876;',
        '4. 新客户机先在 9876 添加自己的企业，再逐平台人工授权；客户承接范围/交付注册按本客户另行配置。',
        '   同工作空间迁移也须重新授权：profiles 登录态跨机/重装后 Windows DPAPI 主密钥不同，Cookie 解不开。',
        '5. 之后发布中心代码层/文本层更新走增量更新包: 对 WorkBuddy 说「更新发布中心」;',
        '   本包是底座（runtime/chrome/node_modules），增量包是补丁；新机先解本包，再跑:',
        '     runtime\\python\\python.exe publish-pipeline\\scripts\\migration_plan.py --packages <更新包目录> --apply --strict-base',
        '   它会按本机 VERSION.json 只装最高版本（累计包，不必逐个补）；显式旧包会被拒绝。',
        '   base 层没变时不必重打本包——`migration_plan.py --source-status` 会直接说该只出增量包。',
        '6. LibreOffice: docx 真实渲染用的便携版已内置在 runtime\\libreoffice\\，新机零下载即可用;',
        '   若该目录缺失、损坏，或需要重建便携版 —— 到 LibreOffice 官网下载 26.2.6 Windows x86-64 的 .msi',
        '   （约 356MB。该安装包 0911 起已从工作空间删除，不随本包）; 装完后把 C:\\Program Files\\LibreOffice',
        '   整棵 robocopy 到 runtime\\libreoffice（⚠ 勿用 msiexec /a 解包镜像，本机会 0xC0000142 起不来）。',
        '',
        '注意: 新机无需安装 Node/Python/playwright/Chrome/LibreOffice/Git——全部已内置在包内（runtime/ 与 chrome-win64/）。'
        ' ⚠ 但**根 .git 不在包里**：仓库历史不随整体包分发，走本地裸仓备份（路径＝repo-local git config `publishcenter.backupPath`，`publish-pipeline\\scripts\\push_git_backup.ps1`；1102 起另推私有 GitHub `origin`）；新机上 git 命令可用、历史没有，要历史从裸仓 clone 或另行拷 .git;',
        '',
        '本包不含的运行状态（属正常，别去找）: publish-pipeline\\progress.json（断点）、auth-state\\（授权状态）、',
        '  input\\ out\\（批次与产物中间物）、本机角色/身份登记 auth-state/、临时文件\\、_archive\\。',
        ('profiles：本包显式携带登录态，仅同机备份适用。' if with_profiles else
         'profiles：本包不带登录态；通用包只留 profiles/，企业备份模式可保留企业空骨架。'),
        '本包也不含凭据（0916 用户定，明文密码不随包走）: publish-pipeline\\credentials.json（各平台账号密码）、',
        '  cred1.json / cred2.json（网易号 COS 凭据）、sites\\official-site\\config.json（站点后台密码）。',
        '  影响：目标机的密码登录 fallback 会失效，授权一律走 9876 扫码（本来就是常规路径）；要用密码登录就在本地新建这些文件。',
        '内容面独立开关（实际是否包含看 打包清单.txt）：默认不含企业图片本体与 AI 产图；',
        '  企业配图\\<企业>\\ 只带 使用说明.md / 配图标签.json / _原件（客户原件），图片本体走 U 盘 asset-mirror；',
        '  产物库\\图片\\ 只有空目录。目标机把自己企业的图放进 企业配图\\<企业>\\ 即可（规则见 企业配图\\使用说明.md）；',
        '  要连图一起交付，打包时加 --with-content（同机整体备份 / 完整快照）。',
        '  ⚠ 企业知识库（知识库\\<企业>知识库\\ 的正文与证件图）默认也不进本包：目标机只拿到空骨架与',
        '     知识库\\使用说明-知识库按客户下发.md。写某家稿前先从 U 盘裸仓 clone 或从公司机拷该企业目录；',
        '     要连知识库一起交付，打包时加 --with-knowledge（默认不带）。',
        '企业备份：--with-enterprises 保留企业注册/范围/客户注册/config；不自动携带图片、知识库或登录态。',
        '  --with-content / --with-knowledge 独立选择；--with-profiles 必须搭配 --with-enterprises，其他凭据仍排除。',
        '复验默认强验空白企业配置（无清单的旧脏包也拒绝）；企业备份须显式 verify_full_package.py <zip> --with-enterprises，',
        '  含 profile 内容时复验还须加 --with-profiles；不得把企业备份当新客户通用包交付。',
    ])


def acquire_pack_lock(outdir):
    """1029 E5：同一输出目录同时只允许一个打包进程。

    9876 的 running 只拦浏览器按钮，拦不住 CLI；两个进程共用 `.part` + 自动取号会互相覆盖，
    且两边都报成功。锁文件超过 2 小时或 pid 已死视为残留。
    """
    os.makedirs(outdir, exist_ok=True)
    lock = os.path.join(outdir, '.pack.lock')
    for _attempt in range(2):
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            pid, age = 0, 999999
            try:
                with open(lock, encoding='utf-8') as f:
                    info = json.load(f)
                pid = int(info.get('pid') or 0)
                age = time.time() - float(info.get('ts') or 0)
            except Exception:
                pass
            alive = False
            if pid > 0:
                try:
                    if os.name == 'nt':
                        import subprocess
                        out = subprocess.run(['tasklist', '/FI', 'PID eq %d' % pid, '/NH'],
                                             capture_output=True, text=True, timeout=10)
                        alive = str(pid) in (out.stdout or '')
                    else:
                        os.kill(pid, 0)
                        alive = True
                except Exception:
                    alive = False
            if alive and pid != os.getpid() and age < 2 * 3600:
                print('❌ 另一个整体包打包进程正在运行（pid=%d，锁 %s）；等它结束再试' % (pid, lock))
                sys.exit(2)
            try:
                os.unlink(lock)
            except OSError:
                pass
            continue
        try:
            os.write(fd, json.dumps({'pid': os.getpid(), 'ts': time.time()}).encode('utf-8'))
        finally:
            os.close(fd)
        atexit.register(lambda: os.path.exists(lock) and os.unlink(lock))
        return lock
    print('❌ 拿不到打包锁: %s' % lock)
    sys.exit(2)


def main():
    with_profiles = '--with-profiles' in sys.argv
    with_enterprises = '--with-enterprises' in sys.argv
    if with_profiles and not with_enterprises:
        print('--with-profiles 必须同时指定 --with-enterprises（同工作空间备份）')
        sys.exit(2)
    with_content = '--with-content' in sys.argv   # 1020：默认通用包；加它才带企业配图图片与 产物库\图片
    with_knowledge = '--with-knowledge' in sys.argv   # 1027：默认通用包；加它才带企业知识库正文与证件图
    store = '--store' in sys.argv   # 1012 增：store 无压缩单文件（构建/新机解压都快；内容多为已压缩二进制，体积与 deflate 相近；U盘单大文件顺序传输场景推荐）
    clean_base = '--clean-base' in sys.argv   # 1112：整体包也要「只认 HEAD」，别把并行会话半成品打进去
    outdir = None
    if '--out' in sys.argv:
        outdir = sys.argv[sys.argv.index('--out') + 1]
    if not outdir:
        outdir = os.path.join(WS, '导出整体包')   # 0908 用户定：CLI 与 9876 按钮统一输出目录
    os.makedirs(outdir, exist_ok=True)
    acquire_pack_lock(outdir)
    vtag = None
    if '--version' in sys.argv:
        # 显式取号（跨机分发时用：旧包已发给别人、本机盘上却查不到，自动取号会重复发同一个号）
        vtag = 'V' + sys.argv[sys.argv.index('--version') + 1].lstrip('Vv')
        # 1027：取号账本记的是整数，带后缀（例 V99-TEST）会在**打包完成之后**才在 write_ledger 崩，
        # 白等一次 2GB I/O。这里提前挡，别让"打了半天然后失败"再发生一次。
        if not vtag[1:].isdigit():
            print('❌ --version 只接受纯数字（例：--version 42 或 V42），收到: %s' % vtag)
            sys.exit(2)   # 尾部是裸 main()，return 不传退码；调用方（9876/AI）要看得到失败
    if not vtag:
        vtag = next_version(outdir)
    out = os.path.join(outdir, 'PublishCenter-%s.zip' % vtag)

    print('打包: %s（profiles: %s；内容素材: %s；知识库: %s；压缩: %s）' % (
        out, '含登录态' if with_profiles else '空骨架',
        '含企业图片' if with_content else '通用包',
        '含知识库' if with_knowledge else '空骨架',
        'store 无压缩' if store else 'deflate'))
    files, empty_dirs = collect(with_profiles, with_content, with_knowledge, with_enterprises)
    clean_subs, clean_excl, clean_info = {}, set(), {'enabled': False}
    if clean_base:
        clean_subs, clean_excl, clean_info = clean_base_plan(files)
        if clean_info['substitutionsFailed']:
            print('❌ --clean-base: 这些已跟踪文件取不到 HEAD 版本，拒绝出一个自证不了的包: %s'
                  % clean_info['substitutionsFailed'])
            sys.exit(6)
        files = [f for f in files if f not in clean_excl]
        print('✅ --clean-base: baseCommit=%s；%d 件未提交改动改用 HEAD 版；%d 件未跟踪件排除'
              % (clean_info['baseCommit'], len(clean_subs), len(clean_excl)))
    if not files:
        print('❌ 收集结果为空，中止')
        sys.exit(1)
    # 安全解压引导件正本必须在（缺了目标机就只能退回无保护的直接解压——那是会覆盖对方知识库的行为）
    if not os.path.isfile(BOOTSTRAP_PS1):
        print('❌ 缺少安全解压引导件正本: %s（目标机将无法安全解压，中止）' % BOOTSTRAP_PS1)
        sys.exit(1)
    with open(BOOTSTRAP_PS1, 'rb') as f:
        bootstrap_ps1 = f.read()
    bootstrap_bat = BOOTSTRAP_BAT.encode('ascii')

    # 打包期间其他进程仍在动文件（如润色任务轮换预览图），消失的文件跳过而不是整体崩掉；
    # 先写 .part 再改名，避免失败时留下半截 zip 冒充正式包
    tmp_out = out + '.part.%d' % os.getpid()
    written, vanished = [], []
    try:
        with zipfile.ZipFile(tmp_out, 'w', zipfile.ZIP_STORED if store else zipfile.ZIP_DEFLATED) as z:
            written, vanished, overrides = write_payload(z, files, empty_dirs, with_enterprises,
                                                         clean_subs, clean_excl)
            prov = package_provenance.compute(WS, written, vtag=vtag)
            prov.update(kind='full-migration',
                        packageMode='enterprise-backup' if with_enterprises else 'generic',
                        withProfiles=with_profiles, withContent=with_content, withKnowledge=with_knowledge)
            z.writestr('打包清单.txt', build_manifest(written, empty_dirs, with_profiles, vtag, prov, with_content, with_knowledge, with_enterprises, overrides))
            z.writestr(package_provenance.PROV_NAME,
                       json.dumps(prov, ensure_ascii=False, indent=1).encode('utf-8'))
            z.writestr('恢复指引.txt', build_guide(with_enterprises, with_profiles))
            if clean_base:
                z.writestr('CLEAN-BASE.json',
                           json.dumps(clean_info, ensure_ascii=False, indent=1).encode('utf-8'))
            # 包根级安全解压引导件：目标机解压前还没有 runtime/python，所以只有 PowerShell 可用
            z.writestr(BOOTSTRAP_PS1_NAME, bootstrap_ps1)
            z.writestr(BOOTSTRAP_BAT_NAME, bootstrap_bat)
        # 关闭后按实际 zip 字节算逐文件 SHA256，再以 append 方式写入（写模式不能读自己的条目）。
        with zipfile.ZipFile(tmp_out, 'r') as zr:
            # 1112: CLEAN-BASE.json 是 --clean-base 时额外写的根条目，不在 written 里；
            # 漏列会让独立验包器报「清单漏列」——它同样是自证件，必须进清单。
            sha_targets = list(written) + (['CLEAN-BASE.json'] if clean_base else [])
            sha_text = build_files_sha256(zr, sha_targets)
        with zipfile.ZipFile(tmp_out, 'a') as za:
            za.writestr(FILES_SHA_NAME, sha_text)
        os.replace(tmp_out, out)
    except BaseException:
        if os.path.exists(tmp_out):
            os.remove(tmp_out)
        raise
    # 同一份引导件再写一份到 zip 同级目录：只把 zip 拷到目标机时也能拿到它（否则得先开 zip 拖出来）
    for nm, data in ((BOOTSTRAP_PS1_NAME, bootstrap_ps1), (BOOTSTRAP_BAT_NAME, bootstrap_bat)):
        try:
            with open(os.path.join(outdir, nm), 'wb') as f:
                f.write(data)
        except OSError as e:
            print('⚠ 引导件未能写到 zip 同级目录:', e)
    if vanished:
        print('⚠ %d 个文件打包期间消失已跳过（通常是别的任务在轮换临时产物）:' % len(vanished))
        for m in vanished[:3]:
            print('   ' + m)
        if len(vanished) > 3:
            print('   …另有 %d 个' % (len(vanished) - 3))

    # ===== 打包后校验 =====
    print('\n== 打包后校验 ==')
    problems = []
    with zipfile.ZipFile(out) as z:
        names = z.namelist()
        enterprise_errors = enterprise_payload_problems(z, with_enterprises, with_profiles)
        problems.extend(enterprise_errors)
        if not enterprise_errors:
            print('企业运行配置自检通过：' + ('显式企业备份' if with_enterprises else '空白通用包'))
        # ⑤ 锚点自检（放在 problems 里＝写不上锚点就不记 V 号：宁可不出包，不出「无法自证的包」）
        if package_provenance.PROV_NAME not in names:
            problems.append('包内缺 %s（锚点没写进去＝包仍无法自证新旧，别当交付件发）'
                            % package_provenance.PROV_NAME)
        else:
            try:
                pv = json.loads(z.read(package_provenance.PROV_NAME).decode('utf-8'))
                if pv.get('packageVersion') != vtag:
                    problems.append('锚点 packageVersion=%r 与本次 %r 不符' % (pv.get('packageVersion'), vtag))
                elif not pv.get('baseFingerprint'):
                    problems.append('锚点里 base 指纹为空（BASE_TOPS 一个都没扫到？）')
                else:
                    print('✅ 包内容锚点: git HEAD=%s｜base 指纹=%s（%s 件）｜VERSION=%s'
                          % (pv.get('gitHead') or '(无 .git，锚点只剩 base 层)',
                             pv.get('baseFingerprint'), pv.get('baseFileCount'), pv.get('repoVersion')))
                    if not pv.get('gitHead'):
                        print('   ⚠ 这台机没有 .git（新机打包的常态）：锚点只保 base 指纹，HEAD 差 N 笔要等回有历史的机器才算得出')
            except ValueError as e:
                problems.append('锚点解析失败: %s' % e)
        # 1112: CLEAN-BASE.json is one extra root entry, only when --clean-base is on.
        # Forgetting it here makes the post-pack assertion fail on an otherwise good zip.
        expect = len(written) + len(empty_dirs) + 6 + (1 if clean_base else 0)   # +2 清单/指引 ＋2 引导件 ＋1 包内容锚点 ＋1 逐文件 SHA256
        if len(names) != expect:
            problems.append('条目数不符: zip=%d 预期=%d' % (len(names), expect))
        non_ascii = [n for n in names if not is_ascii(n)]
        bad_flag = [n for n in non_ascii if not (z.getinfo(n).flag_bits & 0x800)]
        if bad_flag:
            problems.append('中文条目缺 UTF-8 标志: %d 个（如 %s）' % (len(bad_flag), bad_flag[:3]))
        else:
            print('✅ 中文名 UTF-8 标志: %d/%d 全部带标志' % (len(non_ascii), len(non_ascii)))
        if z.testzip() is not None:
            problems.append('CRC 校验失败')
        else:
            print('✅ 全包 CRC 通过（%d 条目）' % len(names))
        keys = ['AGENTS.md', '恢复环境.bat', 'runtime/node/node.exe', 'runtime/python/python.exe',
                'runtime/selfcheck.js', 'runtime/setup-env.ps1', 'chrome-win64/chrome.exe',
                # 0917: 便携 git（工作空间的版本控制与回滚靠它）。进包的是 git 命令本身，
                # **不进包的是根 .git**（无远端，历史是机器本地的）——别把这两件事混为一谈。
                'runtime/git/cmd/git.exe',
                'publish-pipeline/index.js', 'publish-pipeline/config.json',
                'publish-pipeline/node_modules/playwright/package.json',
                'node_modules/playwright/package.json',
                # 0916: 安全解压引导件（包根 + 仓库正本两处都要在，且两边必须逐字节一致）
                BOOTSTRAP_PS1_NAME, BOOTSTRAP_BAT_NAME,
                'publish-pipeline/scripts/' + BOOTSTRAP_PS1_NAME,
                '恢复指引.txt']
        if with_profiles:
            keys.append('publish-pipeline/profiles')
        else:
            keys.append('publish-pipeline/profiles')

        def has(k):  # 目录条目在 zip 里带尾部斜杠，两种形态都认
            return k in names or (k + '/') in names
        missing = [k for k in keys if not has(k)]
        if missing:
            problems.extend('关键条目缺失: ' + k for k in missing)
        else:
            print('✅ 关键条目抽查通过（含 profiles%s、安全解压引导件）' % ('登录态' if with_profiles else '骨架'))

        # 排除清单自检（0916）：交付前直接拿**包内实际内容**反查「运行状态/凭据有没有混进来」。
        # 为什么不能只信 collect()：0911 那条前缀 bug 就是「以为排了、其实一条没排」（常量与比较逻辑对不上），
        # 光看排除清单一字不差也发现不了；这里用同一份常量去比 zip 的 namelist，是独立的一遍核对。
        leaked = []
        for f in sorted(SKIP_FILES):
            if f in names:
                leaked.append(f)
        n_excl = len(SKIP_FILES)
        for top, prefixes in SKIP_PREFIXES.items():
            for p in prefixes:
                pre = (top + '/' + p).replace('\\', '/')
                n_excl += 1
                hit = [n for n in names if n.startswith(pre)]
                if hit:
                    leaked.append('%s（%d 条）' % (pre, len(hit)))
        # 10-08 堵漏：根级登录态探测——cookies*.json 已从 ROOT_GLOBS 摘除；万一将来有人加回去
        # 或换了写法，这里对着包内实际 namelist 当场抓住（同 0911「以为排了其实没排」的教训）。
        n_excl += 1
        root_ck = [n for n in names if '/' not in n and n.startswith('cookies') and n.endswith('.json')]
        if root_ck:
            leaked.append('根级登录态 ' + '、'.join(root_ck))
        if leaked:
            problems.append('排除清单未生效，包内混入: ' + '、'.join(leaked))
        else:
            print('✅ 排除清单自检：%d 项运行状态/凭据确认未进包' % n_excl)

        # 1020：通用包的内容面自检——别让「以为排了、其实没排」再来一次（0911 前缀 bug 同款）。
        if not with_content:
            c_img = [n for n in names if n.startswith('企业配图/')
                     and n.lower().endswith(CONTENT_IMAGE_EXTS)]
            c_pic = [n for n in names if n.startswith('产物库/图片/') and not n.endswith('/')]
            if c_img or c_pic:
                problems.append('通用包混入图片: 企业配图 %d 条 / 产物库\\图片 %d 条（如 %s）'
                                % (len(c_img), len(c_pic), (c_img + c_pic)[:3]))
            else:
                print('✅ 通用包内容面: 企业配图无图片本体、产物库\\图片 仅空骨架')

        # 1027：知识库面自检——同 0911 前缀 bug 的教训，不只看排除规则、直接拿包内 namelist 反查。
        if not with_knowledge:
            kb_bad = [n for n in names if n.startswith('知识库/') and not n.endswith('/')
                      and not n.rsplit('/', 1)[-1].startswith('使用说明')]
            if kb_bad:
                problems.append('通用包混入企业知识库内容 %d 条（如 %s）' % (len(kb_bad), kb_bad[:3]))
            else:
                print('✅ 知识库面: 只有目录骨架与使用说明，无企业正文/证件图')

        # 「包里不许套包」自检（0922）：独立一遍，直接看 zip 里有没有 发布更新包/ 或 导出整体包/
        # 下的条目——陈年更新包混进来会让目标机 apply_update_package.py 的自动选包静默回滚代码。
        # verify_full_package.py 也有一条同类断言，这里先拦一道，别等到交付前才发现。
        nested = [n for n in names
                  if n.replace('\\', '/').split('/', 1)[0] in NEVER_PACKAGE_TOPS]
        if nested:
            problems.append('包内套了包（%d 条，如 %s）' % (len(nested), nested[:3]))
        else:
            print('✅ 未套包：%s 均未进包' % '、'.join(sorted(NEVER_PACKAGE_TOPS)))

        # 引导件防漂：包根那份必须与仓库正本逐字节一致（否则目标机跑的是另一版解压规则，
        # 受保护清单以哪份为准就说不清了）；仓库正本那份由 collect() 自动进包，无需另写
        if BOOTSTRAP_PS1_NAME in names:
            if z.read(BOOTSTRAP_PS1_NAME) != bootstrap_ps1:
                problems.append('包根 %s 与仓库正本不一致（引导件漂开，重打）' % BOOTSTRAP_PS1_NAME)
            else:
                print('✅ 安全解压引导件两处一致（包根 = publish-pipeline/scripts/ 正本，%d 字节）' % len(bootstrap_ps1))

    print('\n✅ 完成: %s（%.1f MB，%d 文件 + %d 空目录）' % (out, os.path.getsize(out) / 1048576, len(written), len(empty_dirs)))
    print('   安全解压引导件: %s + %s' % (os.path.join(outdir, BOOTSTRAP_BAT_NAME), os.path.join(outdir, BOOTSTRAP_PS1_NAME)))
    print('   ⚠ 目标机别直接用资源管理器拖拽/Expand-Archive 解压（会覆盖对方已有的知识库/企业配图）——双击 %s' % BOOTSTRAP_BAT_NAME)
    verify_flags = (' --with-enterprises' if with_enterprises else '') + (' --with-profiles' if with_profiles else '')
    print('   交付前复验: runtime\\python\\python.exe publish-pipeline\\scripts\\verify_full_package.py "%s"%s' % (out, verify_flags))
    print('   顺手导出的《注意事项.docx》见 导出目录 与 暂存位交付物根（随 `publishcenter.backupPath` 反推，1016 布局＝<介质根>\\workspace；U 盘那份改人工批量传，--no-notes 可关）')
    if problems:
        print('❌ 校验问题:')
        for p in problems:
            print('  - ' + p)
        sys.exit(1)
    write_ledger(vtag)   # 校验全绿才记账，保证下一次自动取号不重号/不回退

    # 顺手导《注意事项.docx》（0916 用户定「打完包顺手导一份，常态化」）——与包同行一份、迁移交接目录一份。
    # ⚠ 放在最后且包在 try 里：docx 导出失败（缺 python-docx、E: 盘不在等）不能影响已经打好的包。
    if '--no-notes' not in sys.argv:
        try:
            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            import export_migration_notes as notes
            print('\n== 导出《注意事项.docx》 ==')
            notes.build(zip_path=out, e_copy=('--notes-no-e-copy' not in sys.argv))
        except BaseException as e:
            print('⚠ 注意事项 docx 导出失败（不影响包本身，可事后单独跑 export_migration_notes.py）: %s' % e)


if __name__ == '__main__':
    main()
