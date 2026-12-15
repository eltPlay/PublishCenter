#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_md2batch_encoding.py —— 稿件「编码完整性门」回归（1112 外部机 U+FFFD 事故上报）。

来历（外部机 1112 上报，逐字口径见 规范/各平台写法规范.md「编码完整性门（1112）」）：
  创作班 04:30 落盘时编码管线把汉字按字节解码失败，「一件事」的「事」、「图纸」的「纸」
  各 3 个 UTF-8 字节变成 3 个 U+FFFD，页面渲染成 ♦♦♦。本地 md 与批次 JSON 都是坏的，
  ⚠ 不是平台违禁词过滤（那种本地稿留原词）。根因面在创作班写盘编码，公司机侧能做的
  是在**转批次前**把坏稿拦住——即本测试守的这道门。

为什么必须有这个测试（0908 元规则）：纯文本规则会被漏掉，可判定硬规则必须配脚本校验，
且**要证明它能红**：下面既有「坏稿必拦/干净稿放行」，也有「把判据改坏必红」与
build / --redline / --encoding-only 三个入口的端到端接线断言（单测绿 ≠ 接线生效）。

用法: runtime\\python\\python.exe -X utf8 publish-pipeline\\scripts\\test_md2batch_encoding.py
退出码: 0=全绿 / 1=有断言失败
"""
import sys
import pathlib

sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import md2batch  # noqa: E402

fails = []
_total = [0]


def check(label, cond, detail=""):
    _total[0] += 1
    print(("  [OK]   " if cond else "  [FAIL] ") + label + ("" if cond else "  ← " + detail))
    if not cond:
        fails.append(label)


def has(errs, kw):
    return any(kw in hit or kw in note for _, hit, note in errs)


R = "\ufffd"          # U+FFFD REPLACEMENT CHARACTER
MOJI = "ï¿½"          # EF BF BD 被按 Latin-1 再解一遍的字面痕迹
CLEAN = "第一段正常中文，讲清楚事情本身。\n\n<!--IMG0-->\n\n第二段给两个信息点。\n"

print("== 编码完整性门回归（判据：publish-pipeline/scripts/md2batch.py::encoding_integrity_check）==")

# ---------- 纯函数：坏形态必红 ----------
check("干净中文稿 0 命中", md2batch.encoding_integrity_check(CLEAN) == [])
_e = md2batch.encoding_integrity_check("第一段讲图纸交付。\n第二段写" + R * 3 + "验收。\n")
check("正文 3 连 U+FFFD（事故原形态）判 error", len(_e) == 1 and has(_e, "U+FFFD"), str(_e))
check("行号落在损坏所在行", _e and _e[0][0] == 2, str(_e))
check("命中片段带上下文便于定位", _e and "验收" in _e[0][1], str(_e))
check("计数写进命中串（×3）", _e and "×3" in _e[0][1], str(_e))
_e = md2batch.encoding_integrity_check("# 标题里的" + R + "字\n\n" + CLEAN)
check("标题里 U+FFFD 也判红（redline_check 只收 body_wo_h1 会漏）", has(_e, "U+FFFD"), str(_e))
_e = md2batch.encoding_integrity_check("---\nkeywords: 净化" + R + "车间, 图纸\n---\n\n" + CLEAN)
check("frontmatter keywords 里 U+FFFD 也判红（1013 用词门同型泄漏点）", has(_e, "U+FFFD"), str(_e))
_e = md2batch.encoding_integrity_check("```\n代码围栏内 " + R + " 也算坏\n```\n" + CLEAN)
check("代码围栏内 U+FFFD 也判红（编码门不跳过任何行）", has(_e, "U+FFFD"), str(_e))
_e = md2batch.encoding_integrity_check("<!--IMG0 " + R + "-->\n" + CLEAN)
check("配图占位行内 U+FFFD 也判红", has(_e, "U+FFFD"), str(_e))
_e = md2batch.encoding_integrity_check("一行" + R + "再一行" + R + "\n")
check("同一行多处只合成一条 error（不制造噪音）", len(_e) == 1 and "×2" in _e[0][1], str(_e))
_e = md2batch.encoding_integrity_check("二次解码痕迹：" + MOJI + "\n")
check("ï¿½ 二次解码字面痕迹同样判红", has(_e, "二次解码"), str(_e))

# ---------- 纯函数：不能误伤 ----------
for label, txt in [
    ("生僻字/繁体不误判", "逶迤氤氲，醫療淨化車間；图纸交付。"),
    ("emoji 不误判", "现场🎤与灯光✅都要复核。"),
    ("字面 \\ufffd 转义文本不判红（那是文本不是坏字节）", "技术文里写 \\ufffd 这个码位是允许的。"),
    ("常见破折号/省略号不误判", "底线——这件事……先放一放。"),
    ("空文本不判红", ""),
]:
    check(label, md2batch.encoding_integrity_check(txt) == [], str(md2batch.encoding_integrity_check(txt)))

# ---------- 证明门禁能红：把判据改坏必被抓 ----------
_old = md2batch.REPLACEMENT_CHAR
md2batch.REPLACEMENT_CHAR = "__不可能出现的串__"
check("判据被改坏必红（防止门禁静默失效）",
      md2batch.encoding_integrity_check("正文" + R) == [])
md2batch.REPLACEMENT_CHAR = _old
check("判据还原后恢复可红", bool(md2batch.encoding_integrity_check("正文" + R)))

# ---------- read_article_md：字节层不再抛 traceback ----------
import io  # noqa: E402
import json  # noqa: E402
import shutil  # noqa: E402
import tempfile  # noqa: E402
import contextlib  # noqa: E402
import pathlib as _pl  # noqa: E402

_tmp = _pl.Path(tempfile.mkdtemp(prefix="md2batch_encoding_"))
try:
    _bad = _tmp / "bad-bytes.md"
    _bad.write_bytes("中文正文".encode("utf-8") + b"\xff\xfe" + "结束".encode("utf-8"))
    _txt, _errs = md2batch.read_article_md(_bad, "bad-bytes.md")
    check("文件不是合法 UTF-8：不抛 traceback，转成结构化 error", has(_errs, "非法 UTF-8"), str(_errs))
    check("字节层 error 行号记 0（不是正文行）", _errs and _errs[0][0] == 0, str(_errs))
    check("字节层只报一条（不叠加 replace 出来的字符层噪音）", len(_errs) == 1, str(_errs))

    _ok = _tmp / "clean.md"
    _ok.write_text(CLEAN, encoding="utf-8")
    check("合法 UTF-8 且内容干净：0 error", md2batch.read_article_md(_ok, "clean.md")[1] == [])
    _ch = _tmp / "replacement.md"
    _ch.write_text("正文" + R + "结束\n", encoding="utf-8")
    check("合法 UTF-8 但内容含 U+FFFD：字符层 error",
          has(md2batch.read_article_md(_ch, "replacement.md")[1], "U+FFFD"))

    # ---------- encoding_scan（--encoding-only 的复扫入口）----------
    _scan_dir = _tmp / "scan"
    _scan_dir.mkdir()
    DATE = "20261112"
    FM_SCAN = "---\nplatform: 一点号\ndate: 20261112\nenterprise: 示例企业A\n---\n\n"
    (_scan_dir / f"甲-{DATE}.md").write_text(FM_SCAN + "干净稿\n", encoding="utf-8")
    (_scan_dir / f"乙-{DATE}.md").write_text(FM_SCAN + "坏稿" + R + "\n", encoding="utf-8")
    # 运营文档/报告不进批次，且会正当引用 ï¿½ / U+FFFD 这类术语（1112 首跑误报的复现夹具）
    (_scan_dir / f"运营说明-{DATE}.md").write_text(
        "报告正文里正当讨论 " + MOJI + " 这个术语与 U+FFFD 码位。\n", encoding="utf-8")
    (_scan_dir / f"交接日志-{DATE}.md").write_text("抓包日志 " + R + " 不算稿件\n", encoding="utf-8")
    _old_doc = md2batch.DOC
    md2batch.DOC = _scan_dir
    _buf = io.StringIO()
    with contextlib.redirect_stdout(_buf):
        _n = md2batch.encoding_scan(DATE)
    check("--encoding-only 复扫：命中 1 篇（不是 0 也不是 2）", _n == 1, _buf.getvalue()[-240:])
    check("复扫打印点名坏稿文件名", "乙-" in _buf.getvalue(), _buf.getvalue()[-240:])
    check("运营文档里正当讨论 ï¿½ 术语不误判（无 frontmatter ⇒ 不进批次）",
          "运营说明" not in _buf.getvalue(), _buf.getvalue()[-240:])
    check("交接日志里带 U+FFFD 字符也不误判（历史抓包不是稿件）",
          "交接日志" not in _buf.getvalue(), _buf.getvalue()[-240:])
    check("扫描面收敛后打印跳过数（可复核不是静默漏扫）", "跳过 2 份" in _buf.getvalue(),
          _buf.getvalue()[-240:])
    (_scan_dir / f"乙-{DATE}.md").write_text(FM_SCAN + "修好的稿\n", encoding="utf-8")
    with contextlib.redirect_stdout(io.StringIO()):
        _n2 = md2batch.encoding_scan(DATE)
    check("修好后复扫 0 命中（可复核「这批扫干净了」）", _n2 == 0, str(_n2))
finally:
    md2batch.DOC = _old_doc

# ---------- 端到端接线：build / --redline 两个入口真跑一遍 ----------
# 为什么必须有：纯函数绿 ≠ 接线生效——build() / redline_scan() 里那几行才是真正跑批走的路
# （同 test_md2batch_yidian.py 的教训）。夹具沿用它的合规稿形态，避免别的门抢先判红。
print("== 端到端接线（build / --redline / --encoding-only 三个入口）==")
FM = ("---\nplatform: 一点号\ndate: 20260914\nenterprise: 示例企业A\n"
      "images: a.png,b.png,c.png\n---\n\n")
BODY_OK = ("# 深圳企业做GEO优化，先搞清这三个信息点\n\n第一段交代资讯要素。\n\n<!--IMG0-->\n\n"
           "第二段给信息点。\n\n<!--IMG1-->\n\n第三段收尾。\n\n<!--IMG2-->\n\n"
           "内容由AI生成合成\n\n示例企业A：GEO 系统源码交付 + 企业 AI 知识库，数据私有化。\n")
BAD_MD = FM + BODY_OK.replace("第一段交代资讯要素。", "第一段交代" + R * 3 + "要素。")
GOOD_MD = FM + BODY_OK
E2E_DATE = "20260914"

_old = (md2batch.DOC, md2batch.OUT, md2batch.IMG_ROOT, md2batch.CONTENT_LEDGER_DIR)
_e2e = _pl.Path(tempfile.mkdtemp(prefix="md2batch_encoding_e2e_"))
try:
    md2batch.DOC = _e2e
    md2batch.OUT = _e2e
    md2batch.IMG_ROOT = _e2e
    # 端到端 build() 会写 content-ledger；不隔离就会把真实 产物库/文档/_运营/映射台账 的旧件
    # generated_at 刷成当前时刻（1214 实测）。台账也指到临时目录。
    md2batch.CONTENT_LEDGER_DIR = _e2e / "ledger"
    (_e2e / "示例企业A").mkdir(exist_ok=True)
    _px = bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
                        "0000000a49444154789c6300010000050001"
                        "0d0a2db40000000049454e44ae426082")   # 1×1 PNG
    for _n in ("a.png", "b.png", "c.png"):
        (_e2e / "示例企业A" / _n).write_bytes(_px)
    _f = _e2e / f"一点号联调1-{E2E_DATE}.md"
    _f.write_text(BAD_MD, encoding="utf-8")

    _buf = io.StringIO()
    with contextlib.redirect_stdout(_buf):
        _r = md2batch.build(E2E_DATE, "_e2e.json")
    _out = _buf.getvalue()
    check("坏稿被成批入口拦截（build 返回 None）", _r is None, _out[-220:])
    check("成批入口打印「U+FFFD」判据", "U+FFFD" in _out, _out[-220:])
    check("坏稿不落批次 JSON", not (_e2e / "_e2e.json").exists())

    _buf = io.StringIO()
    with contextlib.redirect_stdout(_buf):
        md2batch.redline_scan(E2E_DATE)
    _out = _buf.getvalue()
    check("--redline 入口同样报 U+FFFD error", "U+FFFD" in _out and "error" in _out, _out[-220:])

    with contextlib.redirect_stdout(io.StringIO()):
        _scan_n = md2batch.encoding_scan(E2E_DATE)
    check("--encoding-only 入口也命中这篇坏稿", _scan_n == 1, str(_scan_n))

    _f.write_text(GOOD_MD, encoding="utf-8")
    _buf = io.StringIO()
    with contextlib.redirect_stdout(_buf):
        _r = md2batch.build(E2E_DATE, "_e2e.json")
    check("干净稿正常出批次（不误伤）", bool(_r) and _r[0]["platforms"] == ["yidian"], _buf.getvalue()[-220:])
    check("干净稿批次 JSON 落盘且含 3 张配图",
          (_e2e / "_e2e.json").exists()
          and len(json.loads((_e2e / "_e2e.json").read_text(encoding="utf-8"))[0]["images"]) == 3)
    check("批次 JSON 正文里不含 U+FFFD（门在写盘前生效）",
          R not in (_e2e / "_e2e.json").read_text(encoding="utf-8"))
finally:
    md2batch.DOC, md2batch.OUT, md2batch.IMG_ROOT, md2batch.CONTENT_LEDGER_DIR = _old[0], _old[1], _old[2], _old[3]
    shutil.rmtree(_tmp, ignore_errors=True)
    shutil.rmtree(_e2e, ignore_errors=True)

check("测试后 DOC/OUT/IMG_ROOT/台账目录已还原（不污染真实目录）",
      (md2batch.DOC, md2batch.OUT, md2batch.CONTENT_LEDGER_DIR) != (_e2e, _e2e, _e2e / "ledger"))

print()
# 项数以实跑打印为准，别手抄
print("== 编码完整性门回归结束：%d 例，失败 %d 例 ==" % (_total[0], len(fails)))
if fails:
    for f in fails:
        print("  FAIL: " + f)
    sys.exit(1)
sys.exit(0)
