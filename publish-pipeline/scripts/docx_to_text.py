# docx_to_text.py —— 把 .docx 抽成纯文本/Markdown（人工补发入口用）
#
# 为什么要有它：9876 的「人工补发」允许上传 .docx（客户/用户手里的稿子多是 docx），
#   而浏览器读不了 docx 正文，只能把文件原样传上来；抽取这一步落在 Python 侧
#   （runtime/python 自带 python-docx 1.2.0，见 AGENTS.md「runtime」条）。
#
# 用法：
#   runtime\python\python.exe publish-pipeline\scripts\docx_to_text.py <in.docx> [out.txt]
#   不给 out.txt 就打到 stdout。失败退出码 1，并把原因写 stderr（server.js 会如实回给页面）。
#
# 抽取口径（够写稿用，不做花哨还原）：
#   · 标题样式（Heading N / 标题 N）→ Markdown `##`~`####`（原文档的一级标题降为 `##`，
#     因为 Markdown 的 `#` 留给"整篇标题"，而标题本身在发布时是单独字段）
#   · 列表样式（List Paragraph / 列表段落）→ 每段一行，保留原文
#   · 普通段落 → 一行一段（空段落丢弃）
#   · 表格 → 逐行「单元格 | 单元格」纯文本（丢了会真的丢内容；不做 Markdown 表格是为了
#     避免发布侧把竖线当表格语法误渲染）
#   ⚠ 不抽取图片（Word 里的图是嵌入媒体，取出来也没有配图归属信息；发布侧一律用
#     `企业配图/<企业>/` 的图，规则见 AGENTS.md「配图穿插规则」）
import sys
import os


def style_tag(p):
    """把 Word 段落样式翻译成 Markdown 标题标记；非标题返回空串。"""
    try:
        name = (p.style.name or '') if p.style is not None else ''
    except Exception:
        name = ''
    low = name.lower()
    for kw, prefix in (('heading', 'H'), ('标题', 'H')):
        if low.startswith(kw):
            tail = name[len(kw):].strip()
            try:
                lvl = int(tail.split()[0].split('.')[0])
            except Exception:
                lvl = 2
            # Word 的 Heading 1 通常是文档大标题，降到 ## 给正文小标题留位
            return '#' * min(max(lvl + 1, 2), 4)
    return ''


def table_lines(tbl):
    out = []
    for row in tbl.rows:
        cells = [c.text.strip().replace('\n', ' ') for c in row.cells]
        if any(cells):
            out.append(' | '.join(cells))
    return out


def extract(path):
    try:
        import docx  # python-docx
    except Exception as e:
        raise RuntimeError('缺 python-docx（用 runtime\\python\\python.exe 跑）：' + str(e))
    d = docx.Document(path)
    lines = []
    for p in d.paragraphs:
        txt = (p.text or '').strip()
        if not txt:
            continue
        tag = style_tag(p)
        lines.append((tag + ' ' + txt) if tag else txt)
    for tbl in d.tables:
        lines.extend(table_lines(tbl))
    return '\n\n'.join(lines).strip()


def main():
    if len(sys.argv) < 2:
        print('用法: docx_to_text.py <in.docx> [out.txt]', file=sys.stderr)
        return 2
    src = sys.argv[1]
    if not os.path.exists(src):
        print('文件不存在: ' + src, file=sys.stderr)
        return 1
    try:
        text = extract(src)
    except Exception as e:
        print('抽取失败: ' + str(e), file=sys.stderr)
        return 1
    if len(sys.argv) >= 3:
        with open(sys.argv[2], 'w', encoding='utf-8') as f:
            f.write(text)
        print('OK %d 字 → %s' % (len(text), sys.argv[2]))
    else:
        sys.stdout.write(text)
    return 0


if __name__ == '__main__':
    sys.exit(main())
