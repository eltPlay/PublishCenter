#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
join_backend_ids.py 的**正反自测**（临时文件，不动真数据）。
用法：runtime\\python\\python.exe publish-pipeline\\scripts\\test_join_backend_ids.py
"""
import io
import json
import os
import subprocess
import sys
import tempfile

WS = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SCRIPT = os.path.join(WS, "publish-pipeline", "scripts", "join_backend_ids.py")
PY = os.path.join(WS, "runtime", "python", "python.exe")

ok = fail = 0


def chk(name, cond, detail=""):
    global ok, fail
    if cond:
        ok += 1
        print("  ✅ " + name)
    else:
        fail += 1
        print("  ❌ " + name + ("  → " + str(detail) if detail else ""))


def run(payload, report, write=False):
    cmd = [PY, SCRIPT, payload, report] + (["--write"] if write else [])
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
    return r.returncode, (r.stdout or "") + (r.stderr or "")


d = tempfile.mkdtemp(prefix="join_ids_")
pay = os.path.join(d, "batch.json")
rep = os.path.join(d, "backfill.json")


def write(payload_items, pairs):
    with io.open(pay, "w", encoding="utf-8") as f:
        json.dump({"items": payload_items}, f, ensure_ascii=False)
    with io.open(rep, "w", encoding="utf-8") as f:
        json.dump({"pairs": pairs}, f, ensure_ascii=False)


# ① 正常：3 篇占位 ID（#0）→ 真 ID 严格降序
write([{"seq": 1, "backendId": 0}, {"seq": 2, "backendId": -1}, {"seq": 3, "backendId": 0}],
      [{"seq": 1, "id": 516}, {"seq": 2, "id": 515}, {"seq": 3, "id": 514}])
code, out = run(pay, rep)
chk("正常批次：核对通过（未加 --write 不改文件）", code == 0 and "严格降序" in out, out[-200:])
code, out = run(pay, rep, write=True)
back = json.load(io.open(pay, encoding="utf-8"))["items"]
chk("--write 写回后 backendId 正确", code == 0 and [b["backendId"] for b in back] == [516, 515, 514], out[-200:])

# ② ID 不是严格降序（篇序与 ID 对不上）→ 必须报错
write([{"seq": 1, "backendId": 0}, {"seq": 2, "backendId": 0}], [{"seq": 1, "id": 515}, {"seq": 2, "id": 516}])
code, out = run(pay, rep)
chk("ID 升序（与「ID 降序↔篇序」矛盾）被拦", code == 1 and "严格降序" in out, out[-200:])

# ③ 报告缺篇序 → 必须报错
write([{"seq": 1, "backendId": 0}, {"seq": 2, "backendId": 0}, {"seq": 3, "backendId": 0}],
      [{"seq": 1, "id": 3}, {"seq": 2, "id": 2}])
code, out = run(pay, rep)
chk("报告缺篇序被拦（不至于静默留下假 ID）", code == 1 and "缺这些篇序" in out, out[-200:])

# ④ pairs 缺字段 → 报参数错
write([{"seq": 1, "backendId": 0}], [{"seq": 1}])
code, out = run(pay, rep)
chk("pairs 缺 id 被拦", code == 2, out[-200:])

# ⑤ 载荷条目缺 seq → 报错
write([{"backendId": 0}], [{"seq": 1, "id": 5}])
code, out = run(pay, rep)
chk("载荷缺 seq 被拦", code == 2, out[-200:])

print("\n结果：%d/%d 通过" % (ok, ok + fail))
sys.exit(0 if fail == 0 else 1)
