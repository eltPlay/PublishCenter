# -*- coding: utf-8 -*-
"""
export_migration_notes.py —— 导出《注意事项.docx》（整体迁移包的使用注意事项，给人照着操作的那份）。

来源：0916 用户要求把「整体包产出 + 拷到目标机怎么用」的注意事项做成文档；同日用户定「打完包顺手导一份，常态化」。
所以它有两个入口：
  * 自动：make_full_package.py 打包**全部校验通过后**自动调本模块的 build()（跳过用 --no-notes）；
  * 手动：本脚本可单独跑——包已存在用 --zip（缺省取 导出整体包/ 里最新的 V*.zip），还没打包用 --next。

用法:
  runtime\\python\\python.exe publish-pipeline\\scripts\\export_migration_notes.py              # 描述最新的包
  runtime\\python\\python.exe publish-pipeline\\scripts\\export_migration_notes.py --next       # 描述「下一个包会是什么样」（还没打包时用）
  runtime\\python\\python.exe publish-pipeline\\scripts\\export_migration_notes.py --no-e-copy  # 不往 E: 迁移相关目录放副本
  runtime\\python\\python.exe publish-pipeline\\scripts\\export_migration_notes.py --no-selftest # 跳过解压器自测（快约 40 秒）

输出:
  <zip 所在目录>\\注意事项.docx          ← 与包同行，跟着包一起交付
  <介质根>\\workspace\\注意事项.docx   ← 迁移交接目录的副本（E: 盘不存在时自动跳过，不报错）

排版遵循 document-skills:docx 的 references/common-rules.md Profile A（正式文档）：
  A4；页边距 上下 2.54cm / 左 3.0cm / 右 2.5cm；正文 宋体+Times New Roman 12pt、两端对齐、首行缩进 2 字符、
  行距 1.3（w:line=312）；标题 黑体加粗纯黑（短文本类文档不用品牌色）；
  表格 Table Grid + 表头 tblHeader + 全行 cantSplit + tblCellMar。
  ⚠ 每个含文字的段落（含表格单元格与列表）都必须显式写行距——技能自带 postcheck.py 的
    行距一致性检查会把「没写=default」与「写了=312」算成两种取值而报不一致。
"""
import argparse
import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))
WS = os.path.dirname(os.path.dirname(HERE))
OUTDIR = os.path.join(WS, '导出整体包')
# 1013 改指 D: 暂存位（用户定：备份件先落暂存位，等指令再一次性传 U 盘）；1016 起**不再写死路径**——
# 旧值把盘符与目录名硬编码在这里，介质一挪层就静默写错地方（AGENTS.md「任何代码不得写死介质路径」
# 同一条规矩）。现在随 repo-local git config `publishcenter.backupPath` 反推（2026-11-02 起；
# legacy `backup` remote 仍作回退），与 mirror_assets_to_usb.ps1 / D 段同源。改成配置键是因为
# OpenChamber 的 source-control 绑定拒绝本地路径 remote。
# 变量名与 `--no-e-copy` 开关沿用不改＝改名会牵动规则册与 AGENTS.md 里已登记的开关字面。
# 判据照旧：反推不到（没配 remote／介质不在／还没迁到新布局）就静默跳过，绝不往 E: 自动写。
def _e_copy_dir():
    try:
        # ⚠ 必须显式 encoding='utf-8'：介质根路径 1017 起含中文（D:\Agent工作软件迁移），
        # 而调用方（usb_full_refresh.ps1）是用裸 python.exe 起我们的——没有 -X utf8，
        # text=True 会按控制台代码页 cp936 解码 git 的 UTF-8 输出，读者线程当场
        # UnicodeDecodeError（打印成 "Exception in thread Thread-3 (_readerthread)"），
        # stdout 变 None ⇒ 下面 .strip() 再炸 AttributeError，整条全刷退 1、盘上一件不收。
        url = (subprocess.run(['git', 'config', '--get', 'publishcenter.backupPath'], cwd=WS,
                              capture_output=True, text=True,
                              encoding='utf-8', errors='replace').stdout or '').strip()
        if not url:
            url = (subprocess.run(['git', 'remote', 'get-url', 'backup'], cwd=WS,
                                  capture_output=True, text=True,
                                  encoding='utf-8', errors='replace').stdout or '').strip()
    except (OSError, ValueError) as e:
        return None
    if not url:
        return None
    repo = os.path.normpath(re.sub(r'^file://+', '', url).replace('/', os.sep)).rstrip(os.sep)
    media = os.path.dirname(os.path.dirname(repo))            # <介质根>\git\X.git -> <介质根>
    try:
        sub = json.load(open(os.path.join(WS, 'publish-pipeline', 'config.json'),
                             encoding='utf-8'))['usbBackup']['workspaceSubdir']
    except (OSError, ValueError, KeyError):
        return None
    dst = os.path.join(media, sub)
    return dst if os.path.isdir(dst) else None


E_COPY_DIR = None    # 兼容旧引用；真值由 _e_copy_dir() 现算（None＝这一份不铺）
NOTE_NAME = '注意事项.docx'
SONG, HEI, TNR = '宋体', '黑体', 'Times New Roman'
LINE = 1.3


# ---------------------------------------------------------------- 事实收集
def newest_zip():
    if not os.path.isdir(OUTDIR):
        return None
    cands = [os.path.join(OUTDIR, f) for f in os.listdir(OUTDIR)
             if (f.startswith('PublishCenter-V') or f.startswith('WorkbuddyWorkSpace-V')) and f.endswith('.zip')]
    if not cands:
        return None
    # 1029 E12：按 V 号选，mtime 只作同号 tie-break（回拷旧包后不会指向旧包）。
    def _key(p):
        m = re.search(r'-V(\d+)\.zip$', os.path.basename(p), re.I)
        return (int(m.group(1)) if m else -1, os.path.getmtime(p))
    return max(cands, key=_key)


def hub_version():
    """发布中心当前版本号——现读 publish-pipeline/VERSION.json。
    为什么现读：这份说明是随包交付的，写死版本号必然漂（0918 徽标停滞那次就是同一形状）。"""
    try:
        with open(os.path.join(WS, 'publish-pipeline', 'VERSION.json'), encoding='utf-8') as f:
            return json.load(f).get('version', '?')
    except Exception:
        return '?'


def facts_from_zip(zip_path):
    """从已有的包里读事实（V 号、条目数、体积）。files 含打包清单/恢复指引/两个引导件（它们也是文件条目）。"""
    with zipfile.ZipFile(zip_path) as z:
        names = z.namelist()
        # 模式展示从包内实际配置复核，不能仅靠一句清单宣称「空白」。
        import verify_full_package as verifier
        blank = not verifier.enterprise_payload_problems(z)
        try:
            metadata = json.loads(z.read('package-provenance.json').decode('utf-8'))
            if not isinstance(metadata, dict):
                metadata = {}
        except (KeyError, ValueError):
            metadata = {}
    files = [n for n in names if not n.endswith('/')]
    dirs = [n for n in names if n.endswith('/')]
    m = re.search(r'(?:WorkbuddyWorkSpace|PublishCenter)-(V\d+)\.zip$', os.path.basename(zip_path))
    return {
        'vtag': m.group(1) if m else 'V?',
        'files': len(files),
        'dirs': len(dirs),
        'entries': len(files) + len(dirs),
        'mb': os.path.getsize(zip_path) / 1048576,
        'zip': zip_path,
        'exists': True,
        'runtimeBlank': blank,
        'packageMode': metadata.get('packageMode', 'legacy-unverified'),
    }


def facts_next():
    """还没打包时：按「下一个 V 号 + 当前工作空间会收进什么」描述。"""
    sys.path.insert(0, HERE)
    import make_full_package as mfp
    files, dirs = mfp.collect(False)  # --next 描述默认空白通用包，不隐式猜测其他旗标
    nf, nd = len(files) + 5, len(dirs)      # 清单/指引/两个引导件/包内容锚点
    prev = newest_zip()
    return {
        'vtag': mfp.next_version(OUTDIR),
        'files': nf,
        'dirs': nd,
        'entries': nf + nd,
        'mb': (os.path.getsize(prev) / 1048576) if prev else None,
        'zip': None,
        'exists': False,
        'runtimeBlank': True,
        'packageMode': 'generic',
    }


def run_selftest():
    """跑解压器正反例自测，返回 (结果串, 是否通过)；取不到就返回 (None, False)。
    为什么放进文档：这份 docx 是给目标机交接用的，里面写着「49 条断言」这种数字最好当场有据可查。"""
    py = os.path.join(WS, 'runtime', 'python', 'python.exe')
    exe = py if os.path.isfile(py) else sys.executable
    script = os.path.join(HERE, 'test_extract_full_package.py')
    if not os.path.isfile(script):
        return None, False
    try:
        r = subprocess.run([exe, script], capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=300)
    except Exception:
        return None, False
    m = re.search(r'(\d+/\d+) 通过', r.stdout or '')
    return (m.group(1), r.returncode == 0) if m else (None, False)


# ---------------------------------------------------------------- docx 工具
def style_fonts(style, cn, en, size, bold=False):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Pt, RGBColor
    style.font.name = en
    style.font.size = Pt(size)
    style.font.bold = bold
    style.font.color.rgb = RGBColor(0, 0, 0)
    rPr = style.element.get_or_add_rPr()
    rf = rPr.find(qn('w:rFonts'))
    if rf is None:
        rf = OxmlElement('w:rFonts')
        rPr.append(rf)
    rf.set(qn('w:ascii'), en)
    rf.set(qn('w:hAnsi'), en)
    rf.set(qn('w:cs'), en)
    rf.set(qn('w:eastAsia'), cn)


def run_fonts(run, cn, en, size, bold=False):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Pt, RGBColor
    run.font.name = en
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = RGBColor(0, 0, 0)
    rPr = run._element.get_or_add_rPr()
    rf = rPr.find(qn('w:rFonts'))
    if rf is None:
        rf = OxmlElement('w:rFonts')
        rPr.append(rf)
    rf.set(qn('w:ascii'), en)
    rf.set(qn('w:hAnsi'), en)
    rf.set(qn('w:cs'), en)
    rf.set(qn('w:eastAsia'), cn)


def build_docx(info, selftest, out_path):
    from docx import Document
    from docx.enum.table import WD_TABLE_ALIGNMENT
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt

    def spacing(p, before=0, after=6, indent=True):
        pf = p.paragraph_format
        pf.line_spacing = LINE
        pf.space_before = Pt(before)
        pf.space_after = Pt(after)
        if indent:
            pf.first_line_indent = Pt(24)      # 2 字符 @12pt = 480 twips
        return p

    def body(doc, text, indent=True, after=6, align=WD_ALIGN_PARAGRAPH.JUSTIFY, size=12):
        p = doc.add_paragraph()
        p.alignment = align
        spacing(p, after=after, indent=indent)
        run_fonts(p.add_run(text), SONG, TNR, size)
        return p

    def bullet(doc, text):
        p = doc.add_paragraph(style='List Bullet')
        p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
        spacing(p, after=3, indent=False)      # 列表用样式自带悬挂缩进，不再加首行缩进
        run_fonts(p.add_run(text), SONG, TNR, 12)
        return p

    def heading(doc, text, level):
        p = doc.add_paragraph(style='Heading %d' % level)
        p.alignment = WD_ALIGN_PARAGRAPH.LEFT if level == 2 else WD_ALIGN_PARAGRAPH.CENTER
        spacing(p, before=(0 if level == 1 else 10), after=(12 if level == 1 else 6), indent=False)
        run_fonts(p.add_run(text), HEI, TNR, 16 if level == 1 else 15, bold=True)
        return p

    def cell(c, text, bold=False, width=None):
        p = c.paragraphs[0]
        p.alignment = WD_ALIGN_PARAGRAPH.LEFT
        spacing(p, after=2, indent=False)
        run_fonts(p.add_run(text), HEI if bold else SONG, TNR, 10.5, bold=bold)
        if width:
            c.width = width
        return c

    def row_flags(row, header=False):
        trPr = row._tr.get_or_add_trPr()
        if header:
            e = OxmlElement('w:tblHeader')
            e.set(qn('w:val'), 'true')
            trPr.append(e)
        trPr.append(OxmlElement('w:cantSplit'))    # 每行都不跨页断开

    def cell_margins(table, top=60, left=110, bottom=60, right=110):
        tblPr = table._tbl.tblPr
        mar = OxmlElement('w:tblCellMar')
        for tag, v in (('top', top), ('left', left), ('bottom', bottom), ('right', right)):
            e = OxmlElement('w:' + tag)
            e.set(qn('w:w'), str(v))
            e.set(qn('w:type'), 'dxa')
            mar.append(e)
        look = tblPr.find(qn('w:tblLook'))         # tblCellMar 必须排在 tblLook 之前
        (look.addprevious(mar) if look is not None else tblPr.append(mar))

    def table(doc, header, rows, widths):
        t = doc.add_table(rows=1, cols=len(header), style='Table Grid')
        t.alignment = WD_TABLE_ALIGNMENT.CENTER
        t.autofit = False
        cell_margins(t)
        for i, h in enumerate(header):
            cell(t.rows[0].cells[i], h, bold=True, width=widths[i])
        row_flags(t.rows[0], header=True)
        for r in rows:
            tr = t.add_row()
            for i, v in enumerate(r):
                cell(tr.cells[i], v, width=widths[i])
            row_flags(tr, header=False)

    def footer_page_number(sec):
        p = sec.footer.paragraphs[0]
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        spacing(p, after=0, indent=False)
        run_fonts(p.add_run('第 '), SONG, TNR, 10.5)
        r = p.add_run(); run_fonts(r, SONG, TNR, 10.5)
        f = OxmlElement('w:fldChar'); f.set(qn('w:fldCharType'), 'begin'); r._element.append(f)
        r2 = p.add_run(); run_fonts(r2, SONG, TNR, 10.5)
        it = OxmlElement('w:instrText'); it.set(qn('xml:space'), 'preserve')
        it.text = ' PAGE \\* MERGEFORMAT '; r2._element.append(it)
        r3 = p.add_run(); run_fonts(r3, SONG, TNR, 10.5)
        f2 = OxmlElement('w:fldChar'); f2.set(qn('w:fldCharType'), 'separate'); r3._element.append(f2)
        r4 = p.add_run('1'); run_fonts(r4, SONG, TNR, 10.5)
        r5 = p.add_run(); run_fonts(r5, SONG, TNR, 10.5)
        f3 = OxmlElement('w:fldChar'); f3.set(qn('w:fldCharType'), 'end'); r5._element.append(f3)
        run_fonts(p.add_run(' 页'), SONG, TNR, 10.5)

    # ---------- 参数化事实 ----------
    if info.get('packageMode') == 'enterprise-backup':
        mode_text = '显式企业备份（--with-enterprises），仅同工作空间迁移，不可当新客户通用包'
    elif info.get('runtimeBlank'):
        mode_text = '空白运行企业配置（通用包）'
    else:
        mode_text = '旧包/未通过空白运行企业配置检查；交新客户前须重新生成并复验'
    v = info['vtag']
    size_txt = ('约 %.2f GB' % (info['mb'] / 1024)) if info['mb'] else '体积以打包结果为准'
    scale = '约 %s 个条目（文件 %s + 空目录骨架 %s）' % (
        format(info['entries'], ','), format(info['files'], ','), info['dirs'])
    st_txt, st_ok = selftest
    if st_txt:
        st_line = ('解压器行为自测（改动打包或解压逻辑后必跑）：runtime\\python\\python.exe '
                   'publish-pipeline\\scripts\\test_extract_full_package.py，本文件导出时实测 %s 通过。' % st_txt)
    else:
        st_line = ('解压器行为自测（改动打包或解压逻辑后必跑）：runtime\\python\\python.exe '
                   'publish-pipeline\\scripts\\test_extract_full_package.py（本文件导出时未取到自测结果）。')

    doc = Document()
    style_fonts(doc.styles['Normal'], SONG, TNR, 12)
    for lv, sz in ((1, 16), (2, 15), (3, 14)):
        style_fonts(doc.styles['Heading %d' % lv], HEI, TNR, sz, bold=True)

    sec = doc.sections[0]
    sec.page_width, sec.page_height = Cm(21.0), Cm(29.7)
    sec.top_margin = sec.bottom_margin = Cm(2.54)
    sec.left_margin, sec.right_margin = Cm(3.0), Cm(2.5)
    footer_page_number(sec)

    heading(doc, '整体迁移包使用注意事项', 1)
    # 元信息分两行各自完整居中：合成一行时长文本会把「整理日期：」与日期拆开，视觉上标签与值分离
    body(doc, '适用对象：PublishCenter 整体迁移包（PublishCenter-V*.zip；旧包名 WorkbuddyWorkSpace-V*.zip 也认）',
         indent=False, after=2, align=WD_ALIGN_PARAGRAPH.CENTER, size=10.5)
    body(doc, '发布中心版本：%s（打包机当前代码，现读 publish-pipeline\\VERSION.json）' % info.get('hub', '?'),
         indent=False, after=2, align=WD_ALIGN_PARAGRAPH.CENTER, size=10.5)
    body(doc, '整理日期：%s' % datetime.date.today().isoformat(),
         indent=False, after=14, align=WD_ALIGN_PARAGRAPH.CENTER, size=10.5)

    heading(doc, '一、打包会产出什么', 2)
    body(doc, '在开发机对 WorkBuddy 说「打整体包」，会在工作空间根的 导出整体包\\ 目录下产出三个文件。'
              '包名里的 V 号由 publish-pipeline\\full-package-versions.json 账本自动递增，不要手工钉版本号。')
    table(doc,
          ['文件', '说明'],
          [['PublishCenter-%s.zip' % v,
            '全量迁移包，%s、%s；内含便携 Node、Python、Git、LibreOffice、Chrome 与 playwright，'
            '以及发布管线代码、skill 正本（.workbuddy\\skills）、知识库骨架/说明、企业配图的说明/标签/_原件、规则参考册（规范\\）'
            '与长期工具脚本（工具脚本\\）' % (size_txt, scale)],
           ['解压整体包.bat',
            '目标机的双击入口；内容刻意全为 ASCII 字符，避免 cmd 按代码页把中文读乱'],
           ['extract_full_package.ps1',
            '安全解压脚本，与包内 publish-pipeline\\scripts\\ 下的正本逐字节一致']],
          [Cm(4.6), Cm(10.9)])
    body(doc, '打包期间会先写 PublishCenter-%s.zip.part，成功才改名，失败自动删除——不会留下半成品冒充正式包。' % v,
         after=4)
    body(doc, '本包运行配置模式：' + mode_text + '。', after=4)
    body(doc, '通用包在 ZIP 写入时把 publish-pipeline/auth-manager/enterprises.json 设为 {list:[],active:null,portOffsets:{}}、'
              'client-scope.json 设为 {}；不带 customers 业务注册 JSON，也不带 profiles 企业子目录；'
              'config.json 保留通用平台/行为设置，portBand=0，recycleDisabledEnterprises/recycleDisabledPairs/externalInstances 为空。'
              '不改出包机正本；这是空白运行企业配置，不是全仓客户资料脱敏，客户文档与原件等仍可能随包。', after=4)
    body(doc, '--with-enterprises 仅用于显式同工作空间迁移：保留企业注册/范围/客户注册/config，'
              '不自动包含图片、知识库或登录态；--with-profiles 必须同时指定它，其他凭据排除不变。'
              '机器角色/身份登记 auth-state/ 在所有模式下均不随包。', after=4)
    body(doc, '内容层按打包清单独立选择：默认不带知识库正文/证件图（--with-knowledge 才携带），'
              '企业配图的图片本体与 产物库\\图片\\ 也不进包（图片走 U 盘 asset-mirror 独立通道）；'
              '要连图一起交付（同机整体备份 / 完整快照）时，打包加 --with-content。', after=4)
    body(doc, '本文件由打包流程自动导出（打整体包成功后顺手生成），也可以单独重导：runtime\\python\\python.exe '
              'publish-pipeline\\scripts\\export_migration_notes.py。加 --next 表示还没打包、先按「下一个包会是什么样」生成。',
         after=4)

    heading(doc, '二、拷到目标机怎么用', 2)
    bullet(doc, '三个文件要一起拷到目标机的同一个目录（zip 加上面那两个引导件）。只拷了 zip 时，先在资源管理器里打开 zip，'
                '把这两个文件拖到 zip 旁边，再双击 bat；不要把整包先解出来。')
    bullet(doc, '双击 解压整体包.bat 即可，目标机不需要预装任何东西。解压之前目标机还没有 Python，所以引导件是 PowerShell 脚本。')
    bullet(doc, '解压目标目录必须是 D:\\path\\to\\workspace。发布管线内有少数按约定路径的硬编码，换路径会告警。')
    bullet(doc, '不要用资源管理器拖拽、也不要用 Expand-Archive 直接解压。直接解压会用包内同名文件覆盖目标机上已有的知识库、'
                '企业配图、产物库、登录态与台账；目标机不是空白机时，这等于把对方自己维护的那份内容回滚成开发机这一份。')
    bullet(doc, '开发机这边也别用 WinRAR/7z 直接把整个工作空间压一个包带走：那样会连 .git\\、临时文件\\、'
                'publish-pipeline\\credentials.json 与 GEO 后台口令文件 '
                '（.workbuddy\\skills\\geo-article-publish\\references\\geo_accounts.json）一起带出去，'
                '也绕开了包根的解压引导件。要交接就说「打整体包」，让 make_full_package.py 按排除清单打，'
                '打完再用 verify_full_package.py 复验。')
    bullet(doc, '若改用 9876 页面上的「导出整体包」按钮，浏览器只会下载到 zip；引导件在 zip 根目录里，'
                '同样需要先在目标机把这两个文件拖出来。')

    heading(doc, '三、安全解压的行为', 2)
    body(doc, '默认行为是：受保护路径上目标机已经存在的文件一律保留、只补齐目标机缺的；代码、运行时与依赖照常覆盖更新。'
              '判定粒度是「文件级同名同路径」，而且解压只覆盖同名文件、从不删除目标机多出来的文件。')
    body(doc, '三个可选开关：-Force 覆盖一切（等同旧的手工解压）、-SkipContent 让知识库与企业配图与产物库三个目录整个不碰、'
              '-DryRun 只试算不落盘。')
    body(doc, '解压明细报告写在 D:\\path\\to\\workspace\\临时文件\\extract_full_package_时间戳.log，'
              '保留了哪些文件、覆盖了哪些文件、有没有被拒绝的非法条目都在里面；控制台中文在 cmd 里可能乱码，以报告文件为准。')
    body(doc, '三类归属记一条就够了：受保护的是「目标机会各自演进」的东西，包括知识库、企业配图、产物库、'
              '.workbuddy\\memory、publish-pipeline 下的 profiles 等登录态目录、根目录活配置（cookies 开头的 json、'
              'website_config.json、website_progress.json、company_config.json、geo-topics.json）以及各企业台账；'
              '还包括 publish-pipeline/auth-manager/enterprises.json、auth-manager/client-scope.json、config.json 和 customers/，'
              '升级已有机器绝不自动删除旧企业名单。根 geo-topics.json 是选题池（旧名 enterprises.json），不是 9876 企业名单。'
              '完整清单见 extract_full_package.ps1 顶部注释；照常覆盖的是 runtime、chrome-win64、node_modules、发布管线代码、'
              '规则参考册（规范\\）、长期工具脚本（工具脚本\\）、AGENTS.md 与 .workbuddy\\skills；'
              '产物库\\文档\\Agent记忆库 在产物库保护侧，同名目标文件保留；运行状态与凭据不进包。')

    heading(doc, '四、包内不含什么、会有什么影响', 2)
    bullet(doc, '运行状态不进包：断点、授权状态、批次输入与输出都不随包走。好处是目标机不会因为带着旧断点而静默跳过任务；'
                '代价是历史断点要留在开发机这边查。')
    bullet(doc, '凭据不进包（现收敛到四处文件）：publish-pipeline\\credentials.json（百家号/网易号等账号密码）、'
                'cred1.json 与 cred2.json（网易号对象存储凭据）、publish-pipeline\\sites\\official-site\\config.json'
                '（示例企业A官网站点后台）、.workbuddy\\skills\\geo-article-publish\\references\\geo_accounts.json'
                '（GEO 后台各企业登录口令，0920 起单独存这一份）。这些凭据在企业备份模式也不会放行。')
    bullet(doc, '由此带来三处要在目标机本地补的：①平台密码登录不可用，授权走 9876 页面扫码（本来就是常规路径），'
                '确实要密码登录就本地新建 credentials.json；②GEO 后台登录脚本 geo_login.js 读不到口令会以退出码 5 停下'
                '（故意不拿空口令试登，防连错锁号），按该脚本的 ENTERPRISES 名单在目标机本地补写 geo_accounts.json 即可；'
                '0924 起一次性登录也可不写盘、改从环境变量取（GEO_LOGIN_PASS=<口令> node geo_login.js <租户>）；'
                '③示例企业A官网（example.com）发文要本地补 publish-pipeline\\sites\\official-site\\config.json。')
    bullet(doc, '登录态跨机必失效：Windows 的 Cookie 由 DPAPI 按用户与系统加密，换机或重装后主密钥不同，'
                '解压过去的 Cookie 解不开，必须逐个平台重新授权。')
    bullet(doc, '本地 git 历史不进包：.git\\ 不在打包白名单里（它是机器本地的后悔药，且体积与凭据都敏感）。'
                '目标机因此「有 git 命令（runtime\\git 便携版）、没有提交历史」；要历史得另外拷 .git，别无脑建远端。')
    bullet(doc, '旧说法“cookies 随包、新机直接登录”已作废：根 cookies*.json 不进包；website_config.json 等根活配置仍沿用原策略，'
                '目标机已有则保留。不要将本次空白运行企业配置修复误称为全仓脱敏。')

    heading(doc, '五、目标机接续步骤', 2)
    bullet(doc, '第一步：双击工作空间根目录的 恢复环境.bat，它会把 runtime 下的 node、python 与便携 git（0917 起随包）'
                '注册进用户 PATH 并跑全项自检；也可以直接对目标机的 WorkBuddy 说「新机初始化发布中心」让它代跑。')
    bullet(doc, '第二步：双击 publish-pipeline\\start-auth-manager.bat 启动授权中心，浏览器打开 http://127.0.0.1:9876。')
    bullet(doc, '第三步：新客户机先在 9876 添加自己的企业，再逐平台人工授权；客户注册/承接范围按本客户另行配置。'
                '升级机器已有名单保留，不自动清空。')
    bullet(doc, '第四步（只用发布管线可跳过）：目标机也上 Qoder CLI 时才需要做两件事——①Agent 记忆的正本自 0924 起在库内 '
                '产物库\\文档\\Agent记忆库\\（随包走），Qoder 自己的记忆位 .qoder\\projects\\<项目键>\\memory 要做成整目录联接指过来，'
                '断了这条联接 Qoder 就「失忆」（重建法见该库 reference-external-paths-20260924.md）；'
                '⚠ ZCode 已于 0924 卸载，旧说法「在 C 盘 .zcode\\ 原路径重建 .workbuddy\\zcode-memory 联接」整条作废；'
                '②两条定时任务（06:00 每日发布＝WorkBuddy 应用侧、00:00 瘦身＝Qoder 侧）的定义存在 C 盘各自的 sqlite 里、'
                '不随包走，prompt 原文已备份在 .workbuddy\\zcode-backup\\automations\\（目录名沿用，Qoder 侧导出件也在这一处），'
                '重建步骤照 .workbuddy\\zcode-backup\\README.md 做。两步都不影响发布管线本身跑起来。')
    bullet(doc, '第五步：之后的代码层更新改用增量更新包（几百 KB，不必再打整体包）——开发机说「打更新包」出包，'
                '把 zip 放进目标机 发布更新包\\ 后对那边的 WorkBuddy 说「更新发布中心」。')
    bullet(doc, '用起来的口径：日常发文一律走命令行（publish-pipeline\\index.js），9876 页面只做三件事——'
                '平台授权、人工补发、发布进度看板（0917 起页面上没有「在线写稿／编辑器」）。')

    heading(doc, '六、交付前后自检', 2)
    bullet(doc, '交付前复验整包：runtime\\python\\python.exe publish-pipeline\\scripts\\verify_full_package.py '
                '导出整体包\\PublishCenter-%s.zip，校验整包 CRC、中文文件名标志、关键条目、'
                '运行状态与凭据未混入、空企业/偏移/范围/客户注册、引导件与仓库正本一致。'
                '企业备份必须由调用者显式加 --with-enterprises，带 profile 内容还须 --with-profiles；'
                '缺清单/伪造清单都不能豁免默认空白检查。' % v)
    bullet(doc, st_line)
    bullet(doc, '目标机环境自检：runtime\\node\\node.exe runtime\\selfcheck.js。')
    bullet(doc, '万一误用直接解压、覆盖了目标机的内容：从目标机自己的备份恢复；本轮之后的包都带引导件，不会再出现这种情况，'
                '而此前已经发出去的老包没有引导件，只能靠手工挑着解或先备份。')

    body(doc, '规则正文见 AGENTS.md 与 规范\\发布打包与迁移.md，两者不一致时以 AGENTS.md 为准。',
         indent=False, after=0, align=WD_ALIGN_PARAGRAPH.CENTER, size=10.5)

    doc.core_properties.title = '整体迁移包使用注意事项'
    doc.core_properties.comments = 'PublishCenter 整体包迁移注意事项（自动导出：export_migration_notes.py）'
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    doc.save(out_path)


# ---------------------------------------------------------------- 入口
def build(zip_path=None, out_dir=None, use_next=False, run_self=True, e_copy=True, quiet=False):
    """生成注意事项 docx，返回写出的路径列表。make_full_package 成功收尾时直接调这里。"""
    info = facts_next() if (use_next or not zip_path) else facts_from_zip(zip_path)
    info['hub'] = hub_version()
    if not info['exists'] and not use_next:
        raise SystemExit('❌ 找不到整体包：%s（还没打包就用 --next）' % (zip_path or OUTDIR))
    selftest = run_selftest() if run_self else (None, False)
    target_dir = out_dir or (os.path.dirname(info['zip']) if info['zip'] else OUTDIR)
    primary = os.path.join(target_dir, NOTE_NAME)
    build_docx(info, selftest, primary)
    outs = [primary]
    e_copy_dir = _e_copy_dir() if e_copy else None
    if e_copy_dir:
        try:
            second = os.path.join(e_copy_dir, NOTE_NAME)
            # ⚠ 同一个文件别自己拷自己：`make_full_package.py --out E:\Agent工作软件迁移\workspace` 时
            #   primary 就落在 E: 目标目录里，shutil.copy2(primary, second) 会抛
            #   [WinError 32] 另一个程序正在使用此文件 —— 那是自拷的假错，不是没写成功
            #   （0923 实测：包已生成、docx 也已在位，却被这句警告误导成"E 盘副本没做"）。
            #   判据用规范化绝对路径比较，别比原始字符串（Windows 上斜杠方向与大小写会不一样）。
            if os.path.normcase(os.path.abspath(primary)) == os.path.normcase(os.path.abspath(second)):
                pass                      # 主输出已经在 E: 目标位，无需副本，也不算失败
            else:
                shutil.copy2(primary, second)
                outs.append(second)
        except OSError as e:
            if not quiet:
                print('⚠ 未能复制到 %s: %s' % (E_COPY_DIR, e))
    if not quiet:
        print('已导出《%s》：%s（%s，%s 条目%s）'
              % (NOTE_NAME, info['vtag'], os.path.basename(primary),
                 format(info['entries'], ','), '，自测 ' + selftest[0] if selftest[0] else ''))
        for p in outs:
            print('  -> %s' % p)
    return outs


def main():
    ap = argparse.ArgumentParser(description='导出《注意事项.docx》（整体迁移包使用注意事项）')
    ap.add_argument('--zip', help='描述哪个包（缺省=导出整体包/ 里最新的 V*.zip）')
    ap.add_argument('--next', action='store_true', help='还没打包：按「下一个包会是什么样」生成')
    ap.add_argument('--out-dir', help='docx 输出目录（缺省=zip 所在目录）')
    ap.add_argument('--no-e-copy', action='store_true', help='不往 %s 放副本' % E_COPY_DIR)
    ap.add_argument('--no-selftest', action='store_true', help='跳过解压器自测（快约 40 秒）')
    a = ap.parse_args()
    z = a.zip or (None if a.next else newest_zip())
    if not z and not a.next:
        print('❌ %s 里没有 PublishCenter-V*.zip——还没打包就加 --next' % OUTDIR)
        return 2
    build(zip_path=z, out_dir=a.out_dir, use_next=a.next,
          run_self=not a.no_selftest, e_copy=not a.no_e_copy)
    return 0


if __name__ == '__main__':
    sys.exit(main())
