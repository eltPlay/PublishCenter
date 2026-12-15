#!/usr/bin/env python3
# test_md2batch_outname.py —— 批次默认文件名与跨企业覆盖保护的回归测试
#
# 为什么要有这组断言（1130）：
#   md2batch 的默认输出名曾硬编码成 f"example_a-{date}-batch.json"（脚本出身示例企业A），于是任何企业
#   转批次不加 --out 都会写进示例企业A的文件名，把示例企业A当天的批次静默盖掉。1127 一次
#   （example_a-261127-batch.CLOBBERED-BY-EXAMPLE_E-SQ.json.bak）、1130 再一次
#   （example_a-261130-batch.CLOBBERED-BY-EXAMPLE_E-SOHU.json.bak）——两次都「脚本没报错、文件没了」。
#   默认名必须由本批内容决定；撞上别的企业必须当出口拒绝，而不是覆盖。
#
# 用法: python scripts/test_md2batch_outname.py     退出码 0=全绿，1=有断言失败
import json
import sys
import pathlib
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import md2batch  # noqa: E402

fails = []


def check(label, cond, detail=""):
    print(("  [OK]   " if cond else "  [FAIL] ") + label + ("" if cond else "  ← " + detail))
    if not cond:
        fails.append(label)


def items(*ents):
    return [{"enterprise": e, "title": "t"} for e in ents]


# ---------- 1) 默认文件名由本批企业决定 ----------
print("\n[1] default_out_name 不写死 example_a")
name = md2batch.default_out_name("20261130", items("示例企业E"))
check("单企业 ⇒ 企业名打头", name == "示例企业E-20261130-batch.json", name)
check("单企业不再产出 example_a-* 名", not name.startswith("example_a-"), name)

mixed = md2batch.default_out_name("20261130", items("示例企业E", "示例企业A"))
check("多企业 ⇒ mixed-*", mixed == "mixed-20261130-batch.json", mixed)
check("空批次 ⇒ mixed-*（不猜归属）", md2batch.default_out_name("20261130", []) == "mixed-20261130-batch.json")
check("企业名里的斜杠被替换（不能当路径分隔符）",
      "/" not in md2batch.default_out_name("20261130", items("A/B")),
      md2batch.default_out_name("20261130", items("A/B")))

# ---------- 2) 跨企业覆盖保护 ----------
print("\n[2] cross_enterprise_overwrite 只在「别的企业」时拦")
with tempfile.TemporaryDirectory() as td:
    p = pathlib.Path(td) / "example_a-261130-batch.json"

    check("文件不存在 ⇒ 不拦", md2batch.cross_enterprise_overwrite(p, items("示例企业E")) is None)

    p.write_text(json.dumps(items("示例企业A"), ensure_ascii=False), encoding="utf-8")

    hit = md2batch.cross_enterprise_overwrite(p, items("示例企业E"))
    check("文件里是示例企业A、本批是示例企业E ⇒ 拦下", hit is not None, repr(hit))
    check("拦下时回报两侧企业名（日志要能看出谁撞谁）",
          hit is not None and hit[0] == ["示例企业A"] and hit[1] == ["示例企业E"], repr(hit))

    check("同一企业重跑（补篇）⇒ 不拦",
          md2batch.cross_enterprise_overwrite(p, items("示例企业A")) is None)
    check("混合批次含示例企业A ⇒ 有交集就不拦",
          md2batch.cross_enterprise_overwrite(p, items("示例企业A", "示例企业E")) is None)

    p.write_text("{不是 JSON", encoding="utf-8")
    check("目标不是批次 JSON ⇒ 不拦（不假装保护成功）",
          md2batch.cross_enterprise_overwrite(p, items("示例企业E")) is None)

    p.write_text(json.dumps([{"title": "无 enterprise 字段"}], ensure_ascii=False), encoding="utf-8")
    check("目标里读不到企业 ⇒ 不拦（无依据不动手）",
          md2batch.cross_enterprise_overwrite(p, items("示例企业E")) is None)

# ---------- 3) 与真实默认名联动：撞名时必须能拦住 ----------
print("\n[3] 默认名 + 保护联动")
with tempfile.TemporaryDirectory() as td:
    real = pathlib.Path(td) / "示例企业E-20261130-batch.json"
    real.write_text(json.dumps(items("示例企业A"), ensure_ascii=False), encoding="utf-8")
    default_name = md2batch.default_out_name("20261130", items("示例企业E"))
    check("默认名撞上别家文件时会被判拦",
          md2batch.cross_enterprise_overwrite(pathlib.Path(td) / default_name, items("示例企业E")) is not None)

print("")
if fails:
    print(f"❌ {len(fails)} 条断言失败：" + "；".join(fails))
    sys.exit(1)
print("✅ 全部断言通过（默认名按企业定 + 跨企业覆盖一律拒绝）")
