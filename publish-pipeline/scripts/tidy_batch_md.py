# -*- coding: utf-8 -*-
"""
tidy_batch_md.py —— 润色稿段落整理：合并到 ≤16 段（不改文字）、超长篇删最短填充段

为什么需要：手写的自然段落约 40 字（2 句），要凑够 800 字往往写成 17-22 段；
而门禁上限是 16 段、字数上限 920。本脚本只做「相邻段合并」与「超长删最短段」，
不改写任何文字，合并后段落读起来反而更连贯。

用法：
  python tidy_batch_md.py 7            # 整理第 07 批
  python tidy_batch_md.py 7 --check     # 只报告不写
"""
import argparse
import io
import re
from pathlib import Path

WORK = Path(r"D:/path/to/workspace\临时文件\_polish_hand")
HEAD = re.compile(r"^##\s*(\d{2})\u3000(.*)$")
MAX_BLOCKS = 16
MAX_CHARS = 920


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("batch", type=int)
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    path = WORK / ("第%02d批-润色稿.md" % args.batch)
    lines = io.open(path, encoding="utf-8").read().splitlines()

    out, cur, blocks, topic = [], None, [], None
    arts = []

    def flush():
        if cur is not None:
            arts.append((cur, topic, blocks[:]))

    for ln in lines:
        m = HEAD.match(ln.strip())
        if m:
            flush()
            cur, topic, blocks = m.group(0), None, []
            continue
        if cur is None:
            out.append(ln)
            continue
        if ln.strip().startswith("TOPIC:"):
            topic = ln.strip()
            continue
        if not ln.strip():
            continue
        blocks.append(ln.strip())
    flush()

    report = []
    for title, tp, blks in arts:
        before_n, before_c = len(blks), sum(len(b) for b in blks)
        # 1) 超长：删最短的填充段
        while sum(len(b) for b in blks) > MAX_CHARS and len(blks) > 6:
            i = min(range(1, len(blks) - 1), key=lambda k: len(blks[k]))
            if len(blks[i]) > 60:            # 没有明显的短段就停手，交给人工
                break
            blks.pop(i)
        # 2) 段数超标：反复合并「合并后总长最小」的相邻对
        while len(blks) > MAX_BLOCKS:
            pairs = [(len(blks[i]) + len(blks[i + 1]), i) for i in range(1, len(blks) - 1)]
            if not pairs:
                break
            _, i = min(pairs)
            blks[i] = blks[i] + blks[i + 1]
            blks.pop(i + 1)
        report.append((title, before_n, before_c, len(blks), sum(len(b) for b in blks)))

    for r in report:
        flag = ""
        if r[3] > MAX_BLOCKS:
            flag += " ⚠段数仍超"
        if not (720 <= r[4] <= MAX_CHARS):
            flag += " ⚠字数越界"
        print("%-28s %2d段/%4d字 → %2d段/%4d字%s" % (r[0][3:25], r[1], r[2], r[3], r[4], flag))

    if args.check:
        return
    buf = list(out)
    for title, tp, blks in arts:
        buf.append(title)
        buf.append(tp)
        for b in blks:
            buf.append(b)
            buf.append("")
    io.open(path, "w", encoding="utf-8").write("\n".join(buf).rstrip() + "\n")
    print("已写回 %s" % path)


if __name__ == "__main__":
    main()
