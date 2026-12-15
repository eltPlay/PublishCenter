#!/usr/bin/env python3
# test_md2batch_yidian.py —— 一点号官方硬规则的回归测试（改 yidian_check 后必跑）
#
# 为什么要有这个：0908 元规则「凡数量/位置/词表类可判定的硬规则，定稿时必须同步写进校验脚本」
# —— 规则写进文档不等于生效，校验脚本才算生效。本文件把每条官方条款钉成一条断言：
#   官方《一点号用户守则/发文规范》 https://mp.yidianzixun.com/static/user_protocol.html
#     一·1 标题禁特殊符号      → case_title_special
#     三·1 推广 ≤50 字         → case_promo_too_long / case_promo_ok
#     三·10 推广文末另起一行   → case_promo_merged_with_body
#     三·9 禁变体推广          → case_variant_promo
#   官方《媒体平台用户使用协议》 4.7.2 AIGC 需加标识 → case_missing_aigc_is_warn_only
#   官方无字数规定（别把 30 字当官方要求） → case_title_len_not_checked
#
# 用法: python scripts/test_md2batch_yidian.py     退出码 0=全绿，1=有断言失败
import sys
import pathlib

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import md2batch  # noqa: E402

LONG_PROMO = ("东莞市示例企业A有限公司（示例品牌旗下），主营 GEO 源码系统研发、GEO+SEO 全域拓客代运营、"
              "AI 智能体应用软件开发、数字化电商系统开发，13 年技术沉淀、380 人团队、60 项软著、"
              "46 项专利、106 项商标，服务客户 2 万+。官网：https://www.example.com ｜ GEO 官网：http://geo.example.com/")
OK_PROMO = "示例企业A：GEO 系统源码交付 + 企业 AI 知识库，数据私有化。"
AIGC = "内容由AI生成合成"

fails = []


def check(label, cond, detail=""):
    print(("  [OK]   " if cond else "  [FAIL] ") + label + ("" if cond else "  ← " + detail))
    if not cond:
        fails.append(label)


def run(title, body_md):
    err, warn = md2batch.yidian_check(title, body_md, "test.md")
    return err, warn


BODY_OK = (f"第一段讲清楚事情本身。\n\n"
           f"<!--IMG0-->\n\n"
           f"第二段给两个信息点。\n\n"
           f"<!--IMG1-->\n\n"
           f"第三段收尾。\n\n"
           f"{AIGC}\n\n"
           f"{OK_PROMO}")

print("== 一点号官方硬规则回归（脚本：publish-pipeline/scripts/md2batch.py::yidian_check）==")

# 0. 常量与词表就位
check("守则三·1 的 50 字上限被写死为 50", md2batch.YIDIAN_PROMO_MAX == 50, str(md2batch.YIDIAN_PROMO_MAX))
check("守则三·9 变体推广词表已进 PLATFORM_REDLINE['yidian']",
      any("变体推广" in note for _, _, note in md2batch.PLATFORM_REDLINE.get("yidian", [])),
      str(md2batch.PLATFORM_REDLINE.get("yidian")))

# 1. 合规稿：0 error
err, warn = run("深圳GEO优化怎么做", BODY_OK)
check("合规稿 0 error", not err, str(err))
check("合规稿 0 warn（含 AI 标识、推广段无链接）", not warn, str(warn))

# 2. 标题特殊符号（官方守则·一·1）
err, _ = run("深圳GEO优化★全流程", BODY_OK)
check("标题含 ★ 判 error（守则·一·1）", any("特殊符号" in note for _, _, note in err), str(err))

# 3. 字数不在校验范围（官方无字数规定）
err, _ = run("这是一个非常非常长的标题用来证明官方没有规定标题字数上限所以不应该报错", BODY_OK)
check("超长标题不判 error（官方未规定字数，勿把 30 字当官方要求）",
      not any("字数" in note for _, _, note in err), str(err))

# 4. 推广段超 50 字（官方守则·三·1）—— 通用长落款模板
err, _ = run("深圳GEO优化怎么做", BODY_OK.replace(OK_PROMO, LONG_PROMO))
check("文末推广段 >50 字判 error（守则·三·1）", any("50 字上限" in note for _, _, note in err), str(err))

# 5. 推广与正文同段（官方守则·三·10）——用「正文长句 + 推广」并成一段（总长必然超 50）
MERGED_BODY = (f"第一段讲清楚事情本身。\n\n<!--IMG0-->\n\n第二段给两个信息点。\n\n<!--IMG1-->\n\n"
               f"这一段是正文最后一句，讲投放之后要怎么复盘、看哪些指标、多久看一次，句子本身就不短了。"
               f"{OK_PROMO}\n\n{AIGC}")
err, _ = run("深圳GEO优化怎么做", MERGED_BODY)
check("推广并入正文段判 error（守则·三·10）", any("50 字上限" in note for _, _, note in err), str(err))

# 6. 声明行垫在最后也不能放跑超长推广段（防"skip 声明行"逻辑被反向利用）
err, _ = run("深圳GEO优化怎么做", BODY_OK.replace(OK_PROMO, LONG_PROMO) + "\n\n" + AIGC)
check("超长推广段在前 + 声明行在后，仍判 error", any("50 字上限" in note for _, _, note in err), str(err))

# 7. 变体推广（官方守则·三·9）
err2, _ = md2batch.redline_check("加威信领取资料。", "yidian", "test.md")
check("正文含「威信」判 error（守则·三·9）", any("变体推广" in note for _, _, note in err2), str(err2))

# 8. 缺 AI 标识 → 只 warn 不 error（协议 4.7.2；权威开关在后台「内容声明」）
err, warn = run("深圳GEO优化怎么做", BODY_OK.replace("\n\n" + AIGC, ""))
check("缺 AI 标识判 warn 而非 error",
      (not err) and any("AI 标识" in hit for _, hit, _ in warn), f"err={err} warn={warn}")

# 9. 推广段含 URL → warn（非官方条款，标为保守建议）
err, warn = run("深圳GEO优化怎么做", BODY_OK.replace(OK_PROMO, "示例企业A 官网 http://geo.example.com/"))
check("推广段含链接判 warn（非官方条款）", (not err) and any("链接" in note for _, _, note in warn), f"err={err} warn={warn}")

# 10. 不误伤：代码围栏内长文本 / 普通列表不参与推广段判定
CODE_BODY = (f"正文先讲背景。\n\n```python\nprint('x' * 200)\n```\n\n"
             f"- 要点一\n- 要点二\n\n{AIGC}\n\n{OK_PROMO}")
err, warn = run("深圳GEO优化怎么做", CODE_BODY)
check("代码围栏/列表不误判为超长推广段", not err, str(err))

# 11. 配图守卫（本仓「配图穿插规则」每篇 3 张；官方只给上限 ≤80）
err, warn = md2batch.yidian_check("深圳GEO优化怎么做", BODY_OK, "test.md", images=[])
check("0 张配图判 error（无图出稿违反配图穿插规则）",
      any("0 张配图" in hit for _, hit, _ in err), f"err={err}")
err, warn = md2batch.yidian_check("深圳GEO优化怎么做", BODY_OK, "test.md", images=["a.png", "b.png"])
check("2 张配图判 warn 不判 error",
      (not err) and any("2 张配图" in hit for _, hit, _ in warn), f"err={err} warn={warn}")
err, warn = md2batch.yidian_check("深圳GEO优化怎么做", BODY_OK, "test.md", images=["a.png", "b.png", "c.png"])
check("3 张配图不报配图相关问题",
      not any("配图" in hit for _, hit, _ in err + warn), f"err={err} warn={warn}")

print()

# ============ 端到端接线测试（临时目录，不碰 产物库/文档）============
# 为什么必须有：yidian_check 单测绿 ≠ 接线生效——build()/redline_scan() 里那几行才是真正跑批走的路，
# 变量名写错在 import/py_compile 阶段都查不出来（同 0912 helpers.js 缺 path 的教训）。
import io                    # noqa: E402
import json                  # noqa: E402
import tempfile              # noqa: E402
import contextlib            # noqa: E402
import pathlib as _pl        # noqa: E402

print("== 端到端接线（build / --redline 两个入口真跑一遍）==")
DATE = "20260914"
FM = "---\nplatform: 一点号\ndate: 20260914\nenterprise: 示例企业A\nimages: a.png,b.png,c.png\n---\n\n"
BAD_MD = (FM + "# 深圳GEO优化★全流程\n\n第一段正文。\n\n<!--IMG0-->\n\n第二段正文。\n\n<!--IMG1-->\n\n"
          "第三段正文。\n\n<!--IMG2-->\n\n" + LONG_PROMO + "\n")
GOOD_MD = (FM + "# 深圳企业做GEO优化，先搞清这三个信息点\n\n第一段交代资讯要素。\n\n<!--IMG0-->\n\n"
           "第二段给信息点。\n\n<!--IMG1-->\n\n第三段收尾。\n\n<!--IMG2-->\n\n"
           f"{AIGC}\n\n{OK_PROMO}\n")

_old = (md2batch.DOC, md2batch.OUT, md2batch.IMG_ROOT, md2batch.CONTENT_LEDGER_DIR)
tmp = _pl.Path(tempfile.mkdtemp(prefix="md2batch_yidian_"))
try:
    md2batch.DOC = tmp
    md2batch.OUT = tmp
    md2batch.IMG_ROOT = tmp
    # 端到端 build() 会写 content-ledger；不隔离就会把真实 产物库/文档/_运营/映射台账 的旧件
    # generated_at 刷成当前时刻（1214 实测）。台账也指到临时目录。
    md2batch.CONTENT_LEDGER_DIR = tmp / "ledger"
    # 0917 起 build()/redline 会校验 frontmatter images 真实存在（md2batch.check_images_exist）——
    # fixture 原先从没建过这几个文件，于是「合规稿出批次」两条断言自 0917 起一直假红（0921 修）。
    (tmp / "示例企业A").mkdir(exist_ok=True)
    _px = bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
                        "0000000a49444154789c6300010000050001"
                        "0d0a2db40000000049454e44ae426082")   # 1×1 PNG
    for _n in ("a.png", "b.png", "c.png"):
        (tmp / "示例企业A" / _n).write_bytes(_px)
    (tmp / f"一点号联调1-{DATE}.md").write_text(BAD_MD, encoding="utf-8")

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        r = md2batch.build(DATE, "_e2e.json")
    out = buf.getvalue()
    check("违规稿被门禁拦截（build 返回 None）", r is None, out[-160:])
    check("违规稿跑批打印「特殊符号」错误", "特殊符号" in out, out[-160:])
    check("违规稿跑批打印「50 字上限」错误", "50 字上限" in out, out[-160:])
    check("违规时不落批次 JSON", not (tmp / "_e2e.json").exists())

    (tmp / f"一点号联调1-{DATE}.md").write_text(GOOD_MD, encoding="utf-8")
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        r = md2batch.build(DATE, "_e2e.json")
    check("合规稿正常出批次（build 返回 items）", bool(r) and r[0]["platforms"] == ["yidian"],
          buf.getvalue()[-160:])
    check("合规稿批次 JSON 落盘且含 3 张配图",
          (tmp / "_e2e.json").exists() and len(json.loads((tmp / "_e2e.json").read_text(encoding="utf-8"))[0]["images"]) == 3)

    (tmp / f"一点号联调1-{DATE}.md").write_text(BAD_MD, encoding="utf-8")
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        md2batch.redline_scan(DATE)
    out = buf.getvalue()
    check("--redline 入口同样报出 yidian 错误", "特殊符号" in out and "error" in out, out[-160:])
finally:
    md2batch.DOC, md2batch.OUT, md2batch.IMG_ROOT, md2batch.CONTENT_LEDGER_DIR = _old
    import shutil
    shutil.rmtree(tmp, ignore_errors=True)

check("测试后 DOC/OUT/IMG_ROOT/台账目录已还原（不污染真实目录）",
      (md2batch.DOC, md2batch.OUT, md2batch.CONTENT_LEDGER_DIR) == (_old[0], _old[1], _old[3]))

print()
if fails:
    print(f"✗ {len(fails)} 条断言失败：" + " / ".join(fails))
    sys.exit(1)
print("✅ 全部断言通过（一点号官方硬规则校验生效）")
