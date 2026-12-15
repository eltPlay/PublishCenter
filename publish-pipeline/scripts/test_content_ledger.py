#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_content_ledger.py —— md2batch 轻量内容账（content-ledger JSONL）回归。

证明：
  1) content_id = 企业+平台+标题+正文 SHA-256 前 16 位；
  2) 写出的字段齐全（客户/平台/批次/标题/字数/图数/门禁/预留发布字段）；
  3) 同一 batch+source_file+platform 重跑是替换，不是重复追加；
  4) 已回填的 publish_task_id / publish_url 不会被重跑清掉。
全程临时目录，不碰真实产物库。
"""
import json
import os
import pathlib
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import md2batch  # noqa: E402

fails = []
def check(label, cond, detail=""):
    print(("  [OK]   " if cond else "  [FAIL] ") + label + ("" if cond else "  ← " + str(detail)))
    if not cond:
        fails.append(label)

with tempfile.TemporaryDirectory() as td:
    old_dir = md2batch.CONTENT_LEDGER_DIR
    md2batch.CONTENT_LEDGER_DIR = pathlib.Path(td) / "映射台账"
    try:
        items = [{
            "enterprise": "示例企业A",
            "platforms": ["csdn"],
            "title": "标题一",
            "content": "正文一" * 20,
            "images": ["a.png", "b.png", "c.png"],
        }]
        meta = [{"source_file": "示例企业A/2026-12/示例企业A-测试-csdn-20261202.md", "warn_count": 2}]
        out = pathlib.Path(td) / "input" / "example_a-20261202-batch.json"
        md2batch.write_content_ledger(items, "20261202", out, meta)
        path = md2batch.CONTENT_LEDGER_DIR / "2026-12" / "content-ledger-20261202.jsonl"
        rows = [json.loads(x) for x in path.read_text(encoding="utf-8").splitlines() if x.strip()]
        check("写出 1 行", len(rows) == 1, rows)
        r = rows[0]
        expect_id = md2batch.content_ledger_id("示例企业A", "csdn", "标题一", "正文一" * 20)
        check("content_id 规则（16 位）", r["content_id"] == expect_id and len(r["content_id"]) == 16, r["content_id"])
        check("字段齐全", all(k in r for k in ("customer", "platform", "batch", "title", "chars", "image_count", "gate_status", "warn_count", "publish_task_id", "publish_url")), r)
        check("图数/警告数", r["image_count"] == 3 and r["warn_count"] == 2, r)
        check("门禁 PASS、发布字段为空", r["gate_status"] == "PASS" and r["publish_task_id"] is None and r["publish_url"] is None, r)

        # 模拟发布侧回填
        r["publish_task_id"] = "task-123"
        r["publish_url"] = "https://example.test/a"
        path.write_text(json.dumps(r, ensure_ascii=False) + "\n", encoding="utf-8")

        # 重跑同键：应替换而不是追加，且保留回填字段
        items[0]["title"] = "标题一（修订）"
        md2batch.write_content_ledger(items, "20261202", out, meta)
        rows2 = [json.loads(x) for x in path.read_text(encoding="utf-8").splitlines() if x.strip()]
        check("同键重跑不重复追加", len(rows2) == 1, rows2)
        check("重跑保留 publish_task_id/url", rows2[0]["publish_task_id"] == "task-123" and rows2[0]["publish_url"] == "https://example.test/a", rows2[0])
        check("重跑更新标题与 content_id", rows2[0]["title"] == "标题一（修订）" and rows2[0]["content_id"] != expect_id, rows2[0])

        # 1211 事故：同一篇稿先落文档根、后归位到企业/月份并重建批次（文件名也换了）。
        # 逻辑身份不变 ⇒ 仍只留一行，且发布回填字段不能丢。
        items[0]["content"] = "正文一改" * 20
        meta[0]["source_file"] = "示例企业A-测试-csdn-20261202.md"
        out2 = pathlib.Path(td) / "input" / "example_a-20261202-batch-v2.json"
        md2batch.write_content_ledger(items, "20261202", out2, meta)
        rows3 = [json.loads(x) for x in path.read_text(encoding="utf-8").splitlines() if x.strip()]
        check("挪目录+重建批次+改稿仍只留一行", len(rows3) == 1, rows3)
        check("逻辑身份不变时保留发布回填", rows3[0]["publish_task_id"] == "task-123" and rows3[0]["publish_url"] == "https://example.test/a", rows3[0])
        check("批次字段跟随最近一次写入", rows3[0]["batch"] == out2.name and rows3[0]["source_file"] == meta[0]["source_file"], rows3[0])

        src = pathlib.Path(__file__).resolve().parent.joinpath("md2batch.py").read_text(encoding="utf-8")
        check("build() 已接线写内容账（源码断言）", "write_content_ledger(items, date_str, out_path, ledger_meta)" in src, "missing")
    finally:
        md2batch.CONTENT_LEDGER_DIR = old_dir

print("")
if fails:
    print("❌ %d 条断言失败：%s" % (len(fails), "；".join(fails)))
    sys.exit(1)
print("✅ 内容账回归全部通过")