#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""AGENTS.md 分节搬运器（0924 立，配合「AGENTS.md 体积上限 30 KB」这条）。

为什么要有它：AGENTS.md 从 82.9 KB 收到 30 KB 要动 20 多个整节，手工 Edit 有两个真实风险——
①0915 那三次事故（取行首片段→留孤立行；取整行没写回→整条规则消失）；②搬册时**改动了正文**。
本脚本把「搬」做成机器动作：**逐字节搬运**（原文与落点必须完全相等）+ **必备规则标记守护**
（rule-checks.js 的 REQUIRED.agents 句子若在搬完后不在 AGENTS.md 里了，直接拒写并还原）。
夜间整理归纳任务（00:00 第五步）也用它，判据同一份。

用法：
    runtime\\python\\python.exe publish-pipeline\\scripts\\agents_sections.py --list
    ... --dump 临时文件\\agents_sections_<YYYYMMDD>\\            # 每节一个文件（无损清单）
    ... --verify 临时文件\\agents_sections_<YYYYMMDD>\\           # 断言：拼接 == 当前 AGENTS.md
    ... --move "<节标题片段>" --to 规范/<册>.md [--pointer "<指针行>"] [--apply]

约定：
  · 节边界＝`## ` 开头的行到下一个 `## ` 之前（`### ` 不算边界，整节带着走）。
  · `--move` 默认 dry-run；`--apply` 才写盘，写前先存 `AGENTS.md.bak-<时间戳>` 到 **`临时文件\agents_sections_backup\`**
    （**不是**工作空间根——那里只准放白名单条目，`selfcheck`「1q」会判红；0924 踩过一次）。
  · 落到目标册时加一行出处标头（`> 自 AGENTS.md 搬入 YYYY-MM-DD，正文一字未改`），正文原样追加在文件末尾。
  · `--pointer` 不给时，自动写 `- **<原节名>** → 见 \`<目标册>\`「<节名>」节。`
"""
import argparse
import io
import json
import os
import re
import subprocess
import sys
import time

WS = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
AGENTS = os.path.join(WS, 'AGENTS.md')
RULE_CHECKS = os.path.join(WS, 'publish-pipeline', 'scripts', 'rule-checks.js')
NODE = os.path.join(WS, 'runtime', 'node', 'node.exe')

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')


def read_agents(src=None):
    with io.open(src or AGENTS, 'r', encoding='utf-8') as f:
        return f.read()


def split_sections(text):
    """返回 [(标题, 该节完整原文)]；文首到第一个 `## ` 之前算 '(前言)'。"""
    lines = text.split('\n')
    secs, cur, title = [], [], '(前言)'
    for ln in lines:
        if ln.startswith('## '):
            secs.append((title, '\n'.join(cur)))
            title, cur = ln[3:].strip(), [ln]
        else:
            cur.append(ln)
    secs.append((title, '\n'.join(cur)))
    return secs


def markers():
    """必备规则标记＝rule-checks.js 的 REQUIRED.agents（唯一实现，别在这儿再抄一份）。"""
    js = "console.log(JSON.stringify(require(%r).REQUIRED.agents))" % RULE_CHECKS.replace('\\', '/')
    out = subprocess.check_output([NODE, '-e', js])
    return json.loads(out.decode('utf-8'))


def find(secs, frag):
    hits = [(t, b) for t, b in secs if frag in t]
    return hits


def cmd_list():
    text = read_agents()
    secs = split_sections(text)
    ms = markers()
    print('AGENTS.md %d 字节（%.1f KB）/ %d 节' % (
        len(text.encode('utf-8')), len(text.encode('utf-8')) / 1024.0, len(secs)))
    for t, b in secs:
        size = len(b.encode('utf-8'))
        hit = [m for m in ms if m in b]
        flag = ('⛔ 含必备标记 %d 个' % len(hit)) if hit else '✅ 可搬'
        print('  %7.1f KB  %-58s  %s' % (size / 1024.0, t[:56].replace('\n', ' '), flag))


def cmd_dump(dest):
    secs = split_sections(read_agents())
    d = os.path.abspath(dest)
    if not os.path.isdir(d):
        os.makedirs(d)
    for i, (t, b) in enumerate(secs, 1):
        safe = re.sub(r'[\\/:*?"<>|（）()]', '_', t)[:60]
        with io.open(os.path.join(d, '%02d__%s.md' % (i, safe)), 'w', encoding='utf-8', newline='\n') as f:
            f.write(b if b.endswith('\n') else b + '\n')
    print('已导出 %d 节 → %s' % (len(secs), d))
    return 0


def cmd_verify(src):
    secs = split_sections(read_agents())
    d = os.path.abspath(src)
    files = sorted(f for f in os.listdir(d) if f.endswith('.md'))
    if len(files) != len(secs):
        print('❌ 清单文件数 %d ≠ 当前节数 %d（AGENTS.md 在导出后又改过）' % (len(files), len(secs)))
        return 1
    joined = ''.join(io.open(os.path.join(d, f), encoding='utf-8').read() for f in files)
    if joined == read_agents():
        print('✅ 无损：清单拼接与当前 AGENTS.md 逐字节相同（%d 字节）' % len(joined.encode('utf-8')))
        return 0
    print('❌ 拼接与当前 AGENTS.md 不一致——逐字节比对后修清单，别硬写')
    for n, (a, b) in enumerate(zip(joined.split('\n'), read_agents().split('\n'))):
        if a != b:
            print('   首个差异 拼接L%d: %s\n            原文L%d: %s' % (n + 1, a[:100], n + 1, b[:100]))
            break
    return 1


def cmd_move(frag, to_rel, pointer, apply, src_rel=None):
    src = os.path.abspath(src_rel) if src_rel else AGENTS
    if src != AGENTS and os.path.abspath(to_rel) == src:
        print('❌ 源册与目标册同一个文件（二级分册要先新建目标册并在 AGENTS.md 参考册表/别名表登记）')
        return 2
    text = read_agents(src)
    secs = split_sections(text)
    hits = find(secs, frag)
    if len(hits) != 1:
        print('❌ "%s" 命中 %d 节，要给得更准（--list 看标题）' % (frag, len(hits)))
        for t, _ in hits:
            print('   - %s' % t)
        return 2
    title, body = hits[0]
    _ = [m for m in markers() if m in body] if src == AGENTS else []   # 规范册在 rule-checks 里 rules:null
    to = os.path.abspath(to_rel)
    if not os.path.isfile(to):
        print('❌ 目标册不存在：%s（新建册要先在 AGENTS.md 文首参考册表/别名表登记）' % to)
        return 2
    ptr = pointer or '- **%s** → 见 `%s`「%s」节。' % (title, to_rel.replace('\\', '/'), title)
    stamp = time.strftime('%Y-%m-%d')
    # 目标册里若已有同名小节（AGENTS.md 这节本来就是从它摘出去的），落点小节名要带后缀，
    # 否则一本册里出现两个一模一样的 `## 标题`，check_style_sync / 人工检索都会懵。
    existing = io.open(to, 'r', encoding='utf-8').read()
    dup = re.search(r'^##\s*%s\s*$' % re.escape(title), existing, re.M) is not None
    head = title + ('（AGENTS.md 摘要 · %s 搬入）' % stamp if dup else '')
    # ⚠ body 本身就以 `## <title>` 开头，所以**非 dup 时不要再印一次标题**——
    #   0924 首版在这里多写了一行 `## title`，导致 19 处落点各出现两个同名标题（已用清理脚本修掉）。
    lead = ('## %s\n\n' % head) if dup else ''
    block = '\n\n---\n\n%s> 自 AGENTS.md 搬入 %s，正文一字未改（搬运器 `publish-pipeline\\scripts\\agents_sections.py`）%s。\n\n%s\n' % (
        lead, stamp, '；本节正文在上方同名节里已有，这份是 AGENTS.md 当时留的摘要，待后续人工合流' if dup else '',
        body.strip('\n'))
    new_agents = text.replace(body if body.endswith('\n') else body + '\n', ptr + '\n', 1)
    if new_agents == text:
        print('❌ 替换没生效（节文本匹配失败），停手')
        return 3
    lost = [m for m in markers() if m in body and m not in new_agents] if src == AGENTS else []
    print('节：%s（%.1f KB）→ %s' % (title, len(body.encode('utf-8')) / 1024.0, to_rel))
    print('%s：%.1f KB → %.1f KB' % (os.path.basename(src), 
        len(text.encode('utf-8')) / 1024.0, len(new_agents.encode('utf-8')) / 1024.0))
    if lost:
        print('❌ 本节含必备规则标记 %d 个，搬走后 AGENTS.md 里就没了 → 拒写：%s' % (len(lost), '；'.join(lost)))
        print('   要么在 --pointer 里把标记句子带上，要么把该标记改登记到目标册（见 rule-checks.js REQUIRED）')
        return 4
    if not apply:
        print('（dry-run，加 --apply 才写盘）')
        return 0
    # ⚠ 备份**不许落在工作空间根**（0924 踩过）：selfcheck「1q」断言根目录只准出现白名单条目，
    #   写在这里＝每次搬册都自己点亮一盏红灯。挪到 临时文件\agents_sections_backup\
    #   （已 gitignore、且走 7 天保留，正好符合"回滚备份是短期的"）。
    bak_dir = os.path.join(WS, '临时文件', 'agents_sections_backup')
    os.makedirs(bak_dir, exist_ok=True)
    bak = os.path.join(bak_dir, os.path.basename(src) + '.bak-' + time.strftime('%Y%m%d-%H%M%S'))
    io.open(bak, 'w', encoding='utf-8', newline='\n').write(text)
    with io.open(to, 'a', encoding='utf-8', newline='\n') as f:
        f.write(block)
    io.open(src, 'w', encoding='utf-8', newline='\n').write(new_agents)
    # 回读复验：正文真的逐字出现在目标册里、且备份与还原源一致
    back = io.open(to, encoding='utf-8').read()
    if body.strip('\n') not in back:
        print('❌ 回读发现正文未逐字落进目标册（已从 %s 还原源文件）' % bak)
        io.open(src, 'w', encoding='utf-8', newline='\n').write(text)
        return 5
    print('✅ 已搬（备份 %s）；回读复验正文逐字在位' % os.path.basename(bak))
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--list', action='store_true')
    ap.add_argument('--dump')
    ap.add_argument('--verify')
    ap.add_argument('--move')
    ap.add_argument('--to')
    ap.add_argument('--pointer')
    ap.add_argument('--from', dest='src', help='源文件（默认 AGENTS.md；册→册二级分册时给 规范/<册>.md）')
    ap.add_argument('--apply', action='store_true')
    a = ap.parse_args()
    if a.list:
        return cmd_list()
    if a.dump:
        return cmd_dump(a.dump)
    if a.verify:
        return cmd_verify(a.verify)
    if a.move:
        if not a.to:
            print('❌ --move 要配 --to <目标册>')
            return 2
        return cmd_move(a.move, a.to, a.pointer, a.apply, a.src)
    print(__doc__)
    return 2


if __name__ == '__main__':
    sys.exit(main())
