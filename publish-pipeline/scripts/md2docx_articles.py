# -*- coding: utf-8 -*-
"""成稿 md → docx（A4 显式设置 / 配图按正文位置内嵌 / 无空段落分页）。

用法：
    python scripts/md2docx_articles.py                      # 默认转 0911 示例企业B 7 篇
    python scripts/md2docx_articles.py <a.md> [<b.md> ...]  # 指定任意 md（可给绝对路径；不带路径则按 产物库/文档 解析）

排版参数（0911 定稿经验，改前先看这几条，都是踩过的坑）：
- 纸张必须显式 A4（python-docx 默认是 Letter，中文稿会错纸）；
- 图片宽高双限 4.7in × 3.0in——只限宽度时竖图会撑爆版面，且图偏大会把正文顶到下一页、尾页只剩一段；
- **图段落要 keep_with_next**（否则图注会被挤到下一页、与图分家）；
- **「关于 XX」结尾标题要 keep_with_next、结尾段要 keep_together**（否则标题孤零零留在页尾、正文掉到下一页近空白页）；
- 分页用 page_break_before，不用「空段落 + 分页符」（后者会多出整页空白）。
- 复核：`python scripts/preview_docx.py <docx> --check-only` 看页数/纸张/空白页；版面改动后须重渲染再看，别凭 HTML 近似判断。
"""
import re
import sys
from pathlib import Path

from PIL import Image
from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Cm, Inches, Pt, RGBColor

DOC = Path(r'D:/path/to/workspace\产物库\文档')
IMG_ROOT = Path(r'D:/path/to/workspace\企业配图')
PH = re.compile(r'^<!--IMG(\d+)-->\s*$')


def img_dir(meta):
    """配图目录按 frontmatter 的 enterprise 解析（多企业通用）；缺省回落示例企业B库。"""
    ent = (meta.get('enterprise') or '').strip()
    d = IMG_ROOT / ent if ent else IMG_ROOT / '示例企业B'
    return d if d.exists() else IMG_ROOT / '示例企业B'

DEFAULT_FILES = [
    '示例企业B-全龄现场三代人-微信公众号1-20260911.md',
    '示例企业B-15国语言声音护照-微信公众号2-20260911.md',
    '示例企业B-复古浪漫回潮-微信公众号3-20260911.md',
    '示例企业B-听歌做公益三和文化-微信公众号4-20260911.md',
    '示例企业B-大湾区巡演深圳站受关注-百家号1-20260911.md',
    '示例企业B-香港到深圳公益同行-百家号2-20260911.md',
    '示例企业B-15国语言现场体验-B站专栏-20260911.md',
]


def parse(md_path):
    t = md_path.read_text(encoding='utf-8')
    fm_raw, body = t.split('---', 2)[1], t.split('---', 2)[2]
    meta = {}
    for k in ('title', 'platform', 'date', 'enterprise', 'topic', 'images'):
        m = re.search(r'^%s:\s*(.+)$' % k, fm_raw, re.M)
        meta[k] = m.group(1).strip() if m else ''
    meta['images'] = [x.strip() for x in meta['images'].split(',') if x.strip()]
    lines = body.split('\n')
    title = next(l[2:].strip() for l in lines if l.startswith('# '))
    rest = lines[lines.index('# ' + title) + 1:]
    cn = len(re.findall(r'[\u4e00-\u9fff]', '\n'.join(l for l in rest if not PH.match(l.strip()) and not l.strip().startswith('>'))))
    return meta, title, rest, cn


def setup(doc):
    s = doc.sections[0]
    s.page_width, s.page_height = Cm(21), Cm(29.7)      # A4（勿依赖模板默认 Letter）
    s.top_margin = s.bottom_margin = Cm(2.2)
    s.left_margin = s.right_margin = Cm(2.4)
    st = doc.styles['Normal']
    st.font.name = 'Microsoft YaHei'
    st.font.size = Pt(10.5)
    st.element.rPr.rFonts.set(qn('w:eastAsia'), '微软雅黑')
    pf = st.paragraph_format
    pf.line_spacing = 1.28
    pf.space_after = Pt(4.5)


def img_size(p):
    w, h = Image.open(p).size
    ratio = w / h
    max_w, max_h = 4.7, 3.0                     # 宽高双限（竖图也压得住；留白给正文，避免尾页只剩一段）
    if ratio >= max_w / max_h:
        return Inches(max_w), None
    return None, Inches(max_h)


def add_body(doc, rest, meta, first=False):
    ph_idx = 0
    for ln in rest:
        s = ln.strip()
        if not s:
            continue
        m = PH.match(s)
        if m:
            if ph_idx < len(meta['images']):
                p = img_dir(meta) / meta['images'][ph_idx]
                if p.exists():
                    w, h = img_size(p)
                    par = doc.add_paragraph()
                    par.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    par.paragraph_format.space_before = Pt(6)
                    par.paragraph_format.space_after = Pt(2)
                    par.paragraph_format.keep_with_next = True   # 图与其图注必须同页
                    par.add_run().add_picture(str(p), width=w, height=h)
                    cap = doc.add_paragraph()
                    cap.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    cap.paragraph_format.space_after = Pt(10)
                    r = cap.add_run('图 %d ｜ %s' % (ph_idx + 1, meta['images'][ph_idx]))
                    r.font.size = Pt(8)
                    r.font.color.rgb = RGBColor(0x80, 0x80, 0x80)
            ph_idx += 1
            continue
        quote = s.startswith('>')
        s = s.lstrip('>').strip()
        if not s:
            continue
        if quote and s.startswith('**'):
            par = doc.add_paragraph()
            par.paragraph_format.left_indent = Cm(0.6)
            par.paragraph_format.space_before = Pt(10)
            par.paragraph_format.keep_with_next = True      # 防「关于示例企业B」标题被留在页尾成为孤行
            r = par.add_run(re.sub(r'\*\*', '', s))
            r.bold = True
            r.font.size = Pt(10)
            continue
        par = doc.add_paragraph()
        if quote:
            par.paragraph_format.left_indent = Cm(0.6)
            par.paragraph_format.keep_together = True        # 结尾介绍段整段不跨页
            r = par.add_run(s)
            r.font.size = Pt(9.5)
            r.font.color.rgb = RGBColor(0x44, 0x44, 0x44)
            continue
        for seg in re.split(r'(\*\*[^*]+\*\*)', s):
            if not seg:
                continue
            if seg.startswith('**') and seg.endswith('**'):
                par.add_run(seg[2:-2]).bold = True
            else:
                par.add_run(seg)


def build(md_name, out_path, with_meta=True, first_article=True):
    meta, title, rest, cn = parse(DOC / md_name)
    doc = Document()
    setup(doc)
    if with_meta and first_article:
        p = doc.add_paragraph()
        r = p.add_run('稿件信息（此块不用复制进平台）')
        r.bold = True
        r.font.size = Pt(9)
        r.font.color.rgb = RGBColor(0x88, 0x88, 0x88)
        info = [
            '平台：%s ｜ 企业：%s ｜ 正文：%d 字' % (meta['platform'], meta['enterprise'], cn),
            '配图（按文中位置 1/2/3）：%s' % ' / '.join(meta['images']),
            '场地口径：全篇只写「在深圳举办」，档期与票价写「主办方暂未公布…留意官方账号公告」',
        ]
        for line in info:
            q = doc.add_paragraph()
            rr = q.add_run(line)
            rr.font.size = Pt(8.5)
            rr.font.color.rgb = RGBColor(0x88, 0x88, 0x88)
            q.paragraph_format.space_after = Pt(2)
    h = doc.add_paragraph()
    h.alignment = WD_ALIGN_PARAGRAPH.CENTER
    h.paragraph_format.space_before = Pt(10)
    h.paragraph_format.space_after = Pt(14)
    if not first_article:
        h.paragraph_format.page_break_before = True     # 分页用段落属性，不用空段落
    r = h.add_run(title)
    r.bold = True
    r.font.size = Pt(16)
    r.font.color.rgb = RGBColor(0x1A, 0x1A, 0x1A)
    r.font.name = 'Microsoft YaHei'          # 先设 name 才会生成 rFonts，否则 rPr 为 None
    r.element.rPr.rFonts.set(qn('w:eastAsia'), '微软雅黑')
    add_body(doc, rest, meta)
    doc.save(str(out_path))
    return cn, len(meta['images'])


if __name__ == '__main__':
    argv = [a for a in sys.argv[1:] if a.strip()]
    md_paths = []
    for a in argv:
        p = Path(a)
        md_paths.append(p if p.is_absolute() else DOC / a)
    if not md_paths:
        md_paths = [DOC / f for f in DEFAULT_FILES]
    missing = [str(p) for p in md_paths if not p.exists()]
    if missing:
        print('!! 找不到 md：%s' % ', '.join(missing))
        sys.exit(2)
    made = []
    for p in md_paths:
        out = p.with_suffix('.docx')
        cn, nimg = build(p.name, out)
        made.append((out.name, cn, nimg, out.stat().st_size / 1024))
    # 合集（同一生成器，逐篇 page_break_before 分页）
    if len(md_paths) > 1:
        comb = DOC / (md_paths[0].name.split('-')[0] + '-%s篇合集-%s.docx' % (len(md_paths), md_paths[0].stem[-8:]))
        doc = Document()
        setup(doc)
        for i, p in enumerate(md_paths):
            meta, title, rest, cn = parse(p)
            h = doc.add_paragraph()
            h.alignment = WD_ALIGN_PARAGRAPH.CENTER
            h.paragraph_format.space_before = Pt(10)
            h.paragraph_format.space_after = Pt(14)
            if i:
                h.paragraph_format.page_break_before = True
            r = h.add_run('[%s] %s' % (meta['platform'], title))
            r.bold = True
            r.font.size = Pt(15)
            add_body(doc, rest, meta)
        doc.save(str(comb))
        made.append((comb.name, 0, 0, comb.stat().st_size / 1024))
    print('生成 docx %d 个：' % len(made))
    for n, cn, ni, kb in made:
        print('  %-56s %5.0f KB %s' % (n, kb, ('%d 字 / %d 图' % (cn, ni)) if cn else ''))
