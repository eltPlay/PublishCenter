#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
join_backend_ids.py —— 把「回填报告里的 seq→后台 ID」join 回载荷 JSON 的 backendId 字段。

为什么需要（0915 实测坑）：`gen_backend_batch.py` 生成载荷时**还没读后台 ID**（第 4 参常传 0），
所以载荷里是 `#0`/`#-1` 这类占位值；而台账（`media_publish.js ledger`）按标题 join 载荷来补
「篇序 / backendId」两列 —— 留着假 ID，台账就是错的（0914 那批就因此要靠考古会话记录）。

只改 `backendId` 字段，`html`/`images` 原样不动（极限词的 fix 结果不能丢）。

用法：
    runtime\\python\\python.exe publish-pipeline\\scripts\\join_backend_ids.py <载荷json> <回填报告json> [--write]
        --write  真的写回载荷（不加则只核对并打印，安全默认）
退出码：0 一致/已写回；1 有对不上的 seq；2 参数或文件问题。
断言（不满足即报错，绝不静默放过）：①报告里 seq 必须覆盖载荷全部篇目；②**篇序 1→N 的后台 ID 必须严格降序**
（这是「当天占位 ID 降序 ↔ 篇序 1→N」规则的机器化验证）；③写回后逐字节可复读。
"""
import argparse
import io
import json
import os
import sys

sys.stdout.reconfigure(encoding="utf-8")


def load(path):
    with io.open(path, encoding="utf-8") as f:
        return json.load(f)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("payload", help="载荷 JSON（临时文件\\_backend_batch_<企业名>\\batchNN.json；0922 前的老批次在不分企业的 _backend_batch\\）")
    ap.add_argument("report", help="回填报告 JSON（含 pairs: [{seq, id}]）")
    ap.add_argument("--write", action="store_true", help="真的写回载荷（默认只核对）")
    a = ap.parse_args()

    for p in (a.payload, a.report):
        if not os.path.exists(p):
            print("文件不存在：" + p)
            return 2

    pl = load(a.payload)
    rep = load(a.report)
    items = pl["items"] if isinstance(pl, dict) and "items" in pl else pl
    pairs = rep.get("pairs")
    if not isinstance(pairs, list) or not pairs:
        print("回填报告里没有 pairs 数组（期望 [{seq, id}]）：" + a.report)
        return 2

    byseq = {}
    for r in pairs:
        seq = r.get("seq")
        rid = r.get("id") or r.get("backendId") or r.get("articleId")
        if seq is None or rid is None:
            print("pairs 里有缺 seq/id 的行：%s" % json.dumps(r, ensure_ascii=False)[:120])
            return 2
        byseq[int(seq)] = int(rid)

    missing = []
    changed = 0
    for it in items:
        seq = int(it.get("seq") or it.get("index") or 0)
        if not seq:
            print("载荷条目缺 seq（无法定位篇序）：%s" % json.dumps(it, ensure_ascii=False)[:100])
            return 2
        if seq not in byseq:
            missing.append(seq)
            continue
        old = it.get("backendId")
        if int(old or 0) != byseq[seq]:
            it["backendId"] = byseq[seq]
            changed += 1
            print("  第%02d篇：backendId %s → %d" % (seq, old, byseq[seq]))

    if missing:
        print("❌ 报告里缺这些篇序的 ID：%s（报告与载荷不是同一批？）" % sorted(missing))
        return 1

    # 断言：篇序 1→N 的后台 ID 严格降序（「ID 降序 ↔ 篇序」规则的机器化验证）
    seqs = sorted(byseq)
    ids = [byseq[s] for s in seqs]
    bad = [(seqs[i], ids[i], ids[i + 1]) for i in range(len(ids) - 1) if ids[i] <= ids[i + 1]]
    if bad:
        print("❌ 篇序→ID 不是严格降序，前几处：%s" % bad[:5])
        print("   说明这批评的不是同一批（或漏了断号处理），**先别出台账**。")
        return 1
    print("✅ 篇序 %d→%d 的 ID 严格降序（%d → %d）" % (seqs[0], seqs[-1], ids[0], ids[-1]))

    if a.write:
        with io.open(a.payload, "w", encoding="utf-8") as f:
            json.dump(pl, f, ensure_ascii=False, indent=1)
        back = load(a.payload)
        bitems = back["items"] if isinstance(back, dict) and "items" in back else back
        ok = all(int(b.get("backendId") or 0) == byseq[int(b.get("seq") or b.get("index"))] for b in bitems)
        print(("✅ 已写回 %s（改了 %d 处，复读核对 %s）" % (a.payload, changed, "通过" if ok else "❌不一致")))
        return 0 if ok else 1

    print("（未加 --write，仅核对；需要写回时重跑并加 --write；本次会改动 %d 处）" % changed)
    return 0


if __name__ == "__main__":
    sys.exit(main())
