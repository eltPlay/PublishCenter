# -*- coding: utf-8 -*-
import json, re, os

P = '<p style="text-indent:2em;line-height:1.8;margin:0 0 16px 0">'
H2 = '<h2 style="font-size:17px;font-weight:bold;margin:20px 0 12px 0">'
H3 = '<h3 style="font-size:16px;font-weight:bold;margin:18px 0 10px 0">'

def md_inline(text):
    text = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', text)
    text = re.sub(r'\[([^\]]+)\]\(([^)]+)\)', r'<a href="\2">\1</a>', text)
    return text

def md_to_html(md):
    lines = md.split('\n')
    html = []
    img_idx = 0
    for line in lines:
        s = line.strip()
        if not s:
            continue
        if s.startswith('### '):
            html.append(H3 + md_inline(s[4:]) + '</h3>')
        elif s.startswith('## '):
            html.append(H2 + md_inline(s[3:]) + '</h2>')
        elif s.startswith('# '):
            continue
        elif s.startswith('【配图位置'):
            html.append(f'<!--IMG{img_idx}-->')
            img_idx += 1
        elif s.startswith('- **') or s.startswith('- '):
            t = md_inline(s[2:])
            html.append(P + t + '</p>')
        else:
            t = md_inline(s)
            html.append(P + t + '</p>')
    return ''.join(html)

def md_to_text(md):
    t = re.sub(r'【配图位置[^\n]*\n?', '', md)
    t = re.sub(r'[#>*`]', '', t)
    t = re.sub(r'\[([^\]]+)\]\([^)]+\)', r'\1', t)
    t = re.sub(r'!\[[^\]]*\]\([^)]*\)', '', t)
    t = re.sub(r'\n{2,}', '\n', t)
    return t.strip()

def parse_md(path):
    with open(path, encoding='utf-8') as f:
        md = f.read()
    m = re.search(r'^## (.+)$', md, re.M)
    title = m.group(1).strip() if m else os.path.basename(path).replace('.md','')
    return title, md

base = r'D:/path/to/workspace'
arts = [
    {
        'id': 'yiru-news-media-1-20260824',
        'file': base + '/示例企业A-新闻稿-篇1-AI搜索改写B端采购逻辑-20260824.md',
        'cover': base + '/配图1-GEO源码系统.png',
        'images': [base + '/配图1-GEO源码系统.png'],
    },
    {
        'id': 'yiru-news-media-2-20260824',
        'file': base + '/示例企业A-新闻稿-篇2-连签百分百派森-GEO生态双轮-20260824.md',
        'cover': base + '/配图3-数字电商与私域.png',
        'images': [base + '/配图3-数字电商与私域.png'],
    },
    {
        'id': 'yiru-news-media-3-20260824',
        'file': base + '/示例企业A-新闻稿-篇3-AI知识库与源码私有化-20260824.md',
        'cover': base + '/配图2-AI智能体与客服.png',
        'images': [base + '/配图2-AI智能体与客服.png'],
    },
]

items = []
for a in arts:
    title, md = parse_md(a['file'])
    html = md_to_html(md)
    content = md_to_text(md)
    paras = [p.strip() for p in md.split('\n\n') if p.strip() and not p.strip().startswith('#') and not p.strip().startswith('【') and not p.strip().startswith('>') and p.strip() != '---']
    # summary: 优先取标题后第一个正文段落（≥30 字），否则标题
    body = next((re.sub(r'[#*`>]', '', p) for p in paras if len(re.sub(r'[#*`>]', '', p)) >= 30), '')
    summary = (body if body else title)[:200]
    item = {
        'id': a['id'],
        'enterprise': '示例企业A',
        'platforms': ['weixin'],
        'title': title,
        'summary': summary,
        'cover': a['cover'],
        'images': a['images'],
        'content': content,
        'html': html,
    }
    items.append(item)
    print('==', item['id'], '==')
    print('title:', title[:60])
    print('summary len:', len(summary), '| content len:', len(content), '| html len:', len(html))

with open(r'D:/path/to/workspace/publish-pipeline/input/items-3news-wx.json', 'w', encoding='utf-8') as f:
    json.dump(items, f, ensure_ascii=False, indent=2)
print('\n已写出 items-3news-wx.json, 共', len(items), '条')
