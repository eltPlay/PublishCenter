# -*- coding: utf-8 -*-
"""
preview_docx.py —— docx 排版检查：优先用 LibreOffice 真实渲染，无则退回 HTML 近似

两种模式：
  * PDF 模式（推荐，需 LibreOffice）：docx → PDF（soffice --headless）→ PyMuPDF 渲染成 PNG。
    这是**唯一能看出真实分页**的方式：页数、纸张尺寸（A4/Letter）、空白页、每页图文分布。
  * HTML 模式（兜底，无需任何外部程序）：按 docx 里的真实属性（字号/行距/段间距/首行缩进/
    图片显示宽度 wp:extent）渲染 HTML，再用 chrome-win64 headless 截图。能看版面比例，
    但**没有分页**，看不出空白页与跨页问题。

用法：
  python preview_docx.py <docx>                    # 自动：有 LibreOffice 走 PDF，否则 HTML
  python preview_docx.py <docx> --pdf --pages 1-4  # 指定渲染页
  python preview_docx.py <docx> --html             # 强制 HTML 近似
  python preview_docx.py <docx> --check-only       # 只出报告，不出图

LibreOffice 查找顺序：runtime/libreoffice/program/soffice.com → C:\\Program Files\\LibreOffice\\... 。
⚠ 本工作空间用**便携解包版**（runtime/libreoffice，665MB，随整体包分发）；
  用 `msiexec /a` 解 MSI 得到的镜像在本机会 0xC0000142（DLL 初始化失败），不要用那条路。
"""
import argparse
import base64
import io
import os
import subprocess
import sys

WS = r'D:/path/to/workspace'
SOFFICE_CANDIDATES = [
    os.path.join(WS, 'runtime', 'libreoffice', 'program', 'soffice.com'),
    r'C:\Program Files\LibreOffice\program\soffice.com',
    r'C:\Program Files (x86)\LibreOffice\program\soffice.com',
]
NS_BLIP = '{http://schemas.openxmlformats.org/drawingml/2006/main}blip'
NS_EXT = '{http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing}extent'
RID = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed'


def find_soffice():
    for p in SOFFICE_CANDIDATES:
        if os.path.isfile(p):
            return p
    return None


def parse_pages(spec, total):
    if not spec:
        return list(range(1, min(total, 5) + 1))
    out = []
    for part in spec.split(','):
        part = part.strip()
        if '-' in part:
            a, b = part.split('-', 1)
            out.extend(range(int(a), int(b) + 1))
        elif part:
            out.append(int(part))
    return [p for p in out if 1 <= p <= total]


def default_outdir(docx):
    """默认输出到源文件同级的 _preview/ 子目录——不要直接写进交付目录（会混入 PDF/PNG）"""
    return os.path.join(os.path.dirname(os.path.abspath(docx)), '_preview')


def pdf_mode(docx, args):
    soffice = find_soffice()
    if not soffice:
        print('[warn] 未找到 LibreOffice，退回 HTML 模式')
        return html_mode(docx, args)
    try:
        import pymupdf as fitz
    except ImportError:
        import fitz

    outdir = args.outdir or default_outdir(docx)
    os.makedirs(outdir, exist_ok=True)
    profile = 'file:///' + os.path.join(WS, '临时文件', '_lo_profile').replace('\\', '/')
    cmd = [soffice, '--headless', '--norestore', '--nolockcheck',
           '-env:UserInstallation=' + profile,
           '--convert-to', 'pdf', '--outdir', outdir, docx]
    r = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8',
                       errors='ignore', timeout=1800)
    stem = os.path.splitext(os.path.basename(docx))[0]
    pdf = os.path.join(outdir, stem + '.pdf')
    if not os.path.isfile(pdf):
        print('[error] 转换失败 rc=%s %s' % (r.returncode, (r.stderr or '')[:200]))
        return 2

    doc = fitz.open(pdf)
    total = doc.page_count
    w, h = doc[0].rect.width, doc[0].rect.height
    paper = {612: 'Letter', 595: 'A4', 596: 'A4'}.get(round(w), '%.0fx%.0f pt' % (w, h))
    blanks, rows = [], []
    for i, page in enumerate(doc):
        txt = page.get_text().strip()
        nimg = len(page.get_image_info())
        rows.append((i + 1, len(txt), nimg))
        if not txt and not nimg:
            blanks.append(i + 1)

    print('== %s' % stem)
    print('   页数 %d ｜ 纸张 %s（%.0f×%.0f pt）｜ 空白页：%s'
          % (total, paper, w, h, ('无 ✅' if not blanks else blanks)))
    if args.verbose:
        for p, n, k in rows:
            print('     p%-3d 文字 %5d 字  图 %d 张' % (p, n, k))

    if not args.check_only:
        for p in parse_pages(args.pages, total):
            pix = doc[p - 1].get_pixmap(dpi=args.dpi)
            f = os.path.join(outdir, '%s_p%02d.png' % (stem, p))
            pix.save(f)
            print('   -> %s' % f)
    doc.close()
    return 0


def html_mode(docx, args):
    from docx import Document
    from docx.shared import Emu

    d = Document(docx)
    parts = {r.rId: r.target_part for r in d.part.rels.values()}
    rows = []
    for p in d.paragraphs[:args.paras]:
        pf = p.paragraph_format
        imgs, width_px = [], None
        for blip in p._p.findall('.//' + NS_BLIP):
            rid = blip.get(RID)
            if rid and rid in parts:
                imgs.append(base64.b64encode(parts[rid].blob).decode())
        ext = p._p.findall('.//' + NS_EXT)
        if ext:
            width_px = round(Emu(int(ext[0].get('cx'))).inches * 96)
        size, bold, color = 11, False, None
        if p.runs:
            r0 = p.runs[0]
            if r0.font.size:
                size = r0.font.size.pt
            bold = bool(r0.bold)
            if r0.font.color and r0.font.color.rgb:
                color = '#{}'.format(r0.font.color.rgb)
        rows.append(dict(text=p.text, imgs=imgs, width=width_px, size=size, bold=bold,
                         color=color,
                         align=str(pf.alignment).split('.')[0] if pf.alignment is not None else '',
                         ls=pf.line_spacing or 1.0,
                         sa=pf.space_after.pt if pf.space_after else 0,
                         sb=pf.space_before.pt if pf.space_before else 0,
                         ind=pf.first_line_indent.pt if pf.first_line_indent else 0))

    out = ["<html><head><meta charset='utf-8'><style>",
           "body{margin:0;background:#eee;font-family:'Microsoft YaHei',sans-serif}",
           ".page{width:794px;margin:0 auto;background:#fff;padding:96px;box-sizing:border-box}",
           "p{margin:0}", "</style></head><body><div class='page'>"]
    for r in rows:
        style = ("font-size:%.1fpx;line-height:%.2f;margin-bottom:%.1fpx;margin-top:%.1fpx;"
                 "text-indent:%.1fpx;" % (r['size'] * 1.333, r['ls'], r['sa'] * 1.333,
                                          r['sb'] * 1.333, r['ind'] * 1.333))
        if r['bold']:
            style += "font-weight:700;"
        if r['color']:
            style += "color:%s;" % r['color']
        if 'CENTER' in r['align']:
            style += "text-align:center;text-indent:0;"
        for b64 in r['imgs']:
            out.append("<p style='text-align:center;margin:%.1fpx 0 1.3px'>"
                       "<img style='width:%dpx' src='data:image/jpeg;base64,%s'></p>"
                       % (r['sb'] * 1.333, r['width'] or 346, b64))
        if r['text']:
            out.append("<p style=\"%s\">%s</p>" % (style, r['text']))
    out.append("</div></body></html>")

    stem = os.path.splitext(os.path.basename(docx))[0]
    outdir = args.outdir or default_outdir(docx)
    os.makedirs(outdir, exist_ok=True)
    html = os.path.join(outdir, stem + '_preview.html')
    io.open(html, 'w', encoding='utf-8').write("\n".join(out))
    print('HTML 预览（无分页）：%s' % html)
    print('  段落 %d / 图片 %d' % (len(rows), sum(len(r['imgs']) for r in rows)))
    print('  截图：chrome-win64\\chrome.exe --headless=new --disable-gpu --hide-scrollbars '
          '--window-size=794,1500 --screenshot=预览.png "file:///%s"' % html.replace('\\', '/'))
    return 0


def main():
    ap = argparse.ArgumentParser(description="docx 排版检查（LibreOffice 真实渲染 / HTML 近似）")
    ap.add_argument("docx")
    ap.add_argument("--pdf", action="store_true", help="强制 PDF 模式")
    ap.add_argument("--html", action="store_true", help="强制 HTML 近似模式")
    ap.add_argument("--pages", default="", help="要出图的页，如 1-4 或 2,5")
    ap.add_argument("--dpi", type=int, default=100)
    ap.add_argument("--paras", type=int, default=78, help="HTML 模式渲染段落数")
    ap.add_argument("--outdir", default="")
    ap.add_argument("--check-only", action="store_true", help="只出报告不出图")
    ap.add_argument("--verbose", action="store_true", help="逐页打印文字/图片数")
    args = ap.parse_args()

    if not os.path.isfile(args.docx):
        print('[error] 文件不存在：%s' % args.docx)
        return 2
    if args.html:
        return html_mode(args.docx, args)
    return pdf_mode(args.docx, args)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001
        print('[error] %s: %s' % (type(e).__name__, e))
        sys.exit(2)
