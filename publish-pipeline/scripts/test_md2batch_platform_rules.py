#!/usr/bin/env python3
# test_md2batch_platform_rules.py —— 各平台硬性规格校验的回归测试（改 PLATFORM_LIMITS / platform_limits_check 后必跑）
#
# 依据层级说明（每条断言后方括号里标注）：
#   [官方]     官方文档或官方编辑器实测（最硬）
#   [实测口径] 平台未公开数字，我们或行业实测所得（可用，但别对外称"官方要求"）
# 出处与条款原文见 AGENTS.md「各平台写法规范」+「AI 标识（全平台口径）」两节。
#
# 用法: python scripts/test_md2batch_platform_rules.py     退出码 0=全绿，1=有断言失败
import sys
import pathlib

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import md2batch  # noqa: E402

fails = []


def check(label, cond, detail=""):
    print(("  [OK]   " if cond else "  [FAIL] ") + label + ("" if cond else "  ← " + detail))
    if not cond:
        fails.append(label)


def run(key, title, body="", images=None):
    return md2batch.platform_limits_check(key, title, body, "test.md", images=images)


def has(errs, kw):
    return any(kw in hit or kw in note for _, hit, note in errs)


print("== 平台硬性规格回归（脚本：publish-pipeline/scripts/md2batch.py::platform_limits_check）==")

# ---------- 正文结构红线：Markdown 表格（1112 用户截图定；md_to_html 无表格分支）[实测口径] ----------
# 判据正本＝md2batch.MD_TABLE_ROW_RE，由 redline_check 在全平台 error 里合成一条
def _rl(body, key="csdn"):
    return md2batch.redline_check(body, key, "test.md")

_e, _ = _rl(u"| 环节 | 频率 | 动作 |\n| --- | --- | --- |\n| 抓 sitemap | 每日 | 报表 |")
check("三列 Markdown 表格判 error（转换器无表格分支）[实测口径]", has(_e, "表格"), str(_e))
_e, _ = _rl(u"| a | b |\n| --- | --- |\n| c | d |", "toutiao")
check("头条两列表格同样判 error（跨平台一条判据）[实测口径]", has(_e, "表格"), str(_e))
_e, _ = _rl(u"正文里出现 A|B|C 这种不带行首竖线的写法")
check("行中竖线不误判（只有行首竖线才算表格）[实测口径]", not has(_e, "表格"), str(_e))
_e, _ = _rl(u"- 抓 sitemap：每日一次\n- 抓正文指纹：每日一次")
check("`-` 分条写法通过（这就是替代写法）[实测口径]", not has(_e, "表格"), str(_e))
_e, _ = _rl(u"```markdown\n| a | b |\n| --- | --- |\n```")
check("代码围栏内的表格示例不判负（CSDN 教程稿要展示 md 语法）[实测口径]", not has(_e, "表格"), str(_e))
_e, _ = _rl(u"围栏外再来一张：\n\n| 状态 | 判据 |\n| --- | --- |\n| 静默改 | 字段失守 |")
check("围栏关闭后仍继续判负（开关没漏关）[实测口径]", has(_e, "表格"), str(_e))

# ---------- 百家号 标题 2–64 字 [官方·编辑器实测] ----------
err, _ = run("baijiahao", "A")
check("百家号 1 字标题判 error（下限 2 字）[官方]", has(err, "下限"), str(err))
err, _ = run("baijiahao", "短标题")
check("百家号 3 字标题通过 [官方]", not err, str(err))
err, _ = run("baijiahao", "题" * 65)
check("百家号 65 字标题判 error（上限 64 字）[官方]", has(err, "上限"), str(err))
err, _ = run("baijiahao", "题" * 64)
check("百家号 64 字标题通过（边界）[官方]", not err, str(err))

# ---------- 网易号 标题 ≥12 字 / 无句号 / 无 emoji [官方·封面标题优化指南] ----------
# ⚠ 边界用例一律用程序化构造（"题"*N）——手写中文串时我数错过字数（11 当成 12），别靠肉眼数
err, _ = run("netease", "题" * 11)
check("网易号 11 字标题判 error（下限 12 字）[官方]", has(err, "下限"), str(err))
err, _ = run("netease", "题" * 12)
check("网易号 12 字标题通过（边界）[官方]", not err, str(err))
err, _ = run("netease", "网易号标题不能以句号结尾。")
check("网易号标题句号结尾判 error [官方]", has(err, "句号"), str(err))
err, _ = run("netease", "网易号标题🚀带表情符号示例")
check("网易号标题含 emoji 判 error [官方]", has(err, "emoji"), str(err))

# ---------- 小红书 标题 ≤20 / 正文 ≤1000 [实测口径] ----------
err, _ = run("xiaohongshu", "题" * 21)
check("小红书 21 字标题判 error（上限 20）[实测口径]", has(err, "上限"), str(err))
err, _ = run("xiaohongshu", "题" * 20, "正文" * 500)
check("小红书正文 1000 字通过（边界）[实测口径]", not err, str(err))
err, _ = run("xiaohongshu", "标题", "正文" * 501)
check("小红书正文 1001 字判 error [实测口径]", has(err, "上限"), str(err))

# ---------- 抖音图文 标题 ≤20 / 正文 ≤4000 / 图 ≤10 [用户 2026-12-14 定稿口径] ----------
err, _ = run("douyin", "题" * 21)
check("抖音 21 字标题判 error [用户 2026-12-14 定稿口径]", has(err, "上限"), str(err))
err, _ = run("douyin", "标题", "字" * 4000)
check("抖音正文 4000 字通过（边界）[用户 2026-12-14 定稿口径]", not err, str(err))
err, _ = run("douyin", "标题", "字" * 4001)
check("抖音正文 4001 字判 error（上限 4000）[用户 2026-12-14 定稿口径]", has(err, "上限"), str(err))
err, _ = run("douyin", "标题", "正文", images=["图%d.png" % i for i in range(10)])
check("抖音 10 图通过（边界）[用户 2026-12-14 定稿口径]", not err, str(err))
err, _ = run("douyin", "标题", "正文", images=["图%d.png" % i for i in range(11)])
check("抖音 11 图判 error（图数上限 10）[用户 2026-12-14 定稿口径]", has(err, "配图"), str(err))

# ---------- 快手 标题×2+正文 ≤500（安全线 430）[实测口径] ----------
err, _ = run("kuaishou", "标题", "字" * 600)
check("快手正文超 500 判 error [实测口径]", has(err, "上限"), str(err))
_, warn = run("kuaishou", "标题", "字" * 470)
check("快手 470 字判 warn（超安全线 430 但未破硬限 500）",
      any("安全线" in note for _, _, note in warn), str(warn))
err, warn = run("kuaishou", "十个字的标题在这里", "字" * 400)
check("快手按「标题×2+正文」取大者判定（410+20=430 不报）",
      not err and not any("安全线" in note for _, _, note in warn), f"err={err} warn={warn}")

# ---------- 视频号图文 标题 ≤22 / 描述 ≤1000 [实测口径] ----------
err, _ = run("channels", "题" * 23)
check("视频号 23 字标题判 error（上限 22）[实测口径]", has(err, "上限"), str(err))
err, _ = run("channels", "题" * 22)
check("视频号 22 字标题通过（边界）[实测口径]", not err, str(err))

# ---------- 微博 正文 ≤2000；1214 用户最终口径：AI 标识不是必填（出现/缺失都不报，只保留识别）----------
# 1202「缺行 warn/看位置」与 1203「出现即 error」两代判据都作废，别再按它们改回去。
err, warn = run("weibo", "标题", "字" * 2001)
check("微博正文 2001 字判 error [适配器硬限]", has(err, "上限"), str(err))
check("AI 标识现行模式＝optional（正本 platform-rules.json md2batch.ai_label.mode）",
      md2batch.AI_LABEL_MODE == "optional", md2batch.AI_LABEL_MODE)
err, warn = run("weibo", "标题", "正文")
check("微博正文没写标准 AI 标识行不报（1214：不是必填）",
      not err and not any("AI 标识" in hit for _, hit, _ in warn), f"err={err} warn={warn}")
err, warn = run("weibo", "标题", "正文\n\n" + md2batch.AI_LABEL_TEXT)
check("微博正文出现标准 AI 标识行也不报（1214：可选，不再拦截）",
      not has(err, "AI 标识") and not any("AI 标识" in hit for _, hit, _ in warn), f"err={err} warn={warn}")

err, warn = run("weibo", "标题", "正文\n\n" + md2batch.AI_LABEL_TEXT + "\n\n尾部")
check("标准 AI 标识行不在最后一行也不报（1214：位置不再是判据）",
      not has(err, "AI 标识") and not any("AI 标识" in hit for _, hit, _ in warn), f"err={err} warn={warn}")
check("识别能力保留：has_ai_label 命中标准行", md2batch.has_ai_label("正文\n\n" + md2batch.AI_LABEL_TEXT) is True)
check("识别能力保留：无标准行返回 False", md2batch.has_ai_label("正文") is False)

# ---------- 官方无数字的平台：不设阈值（宁缺勿造）----------
# 载荷里不再放 AI 标识行：1203 起它在任何平台都是 error，会把「不校字数」这条测成假红。
for k in ("yidian", "weixin", "sohu", "toutiao", "zhihu", "csdn", "shunqi", "bilibili"):
    err, warn = run(k, "题" * 200, "字" * 5000)
    check(f"{k} 未取得官方数字 → 不校字数（避免把行业传闻当规则）", not err and not warn, f"err={err} warn={warn}")

# ---------- 依据层级标注齐全 ----------
check("PLATFORM_LIMITS 每条都带 src 依据说明",
      all(isinstance(v, dict) and v.get("src") for v in md2batch.PLATFORM_LIMITS.values()),
      str(list(md2batch.PLATFORM_LIMITS)))

# ---------- 正文裸 HTML 标签门（1119 立；图注被写成 <p style> 后渲染成字面标签）[实测口径] ----------
def _html(body, key="weixin"):
    return md2batch.body_html_check(body, key, "test.md")

_e = _html(u"<!--IMG0-->\n\n<p style=\"font-size:12px;color:#999\">示意图：AI 生成示意图</p>")
check("图注写成 <p style> 判 error（渲染器会 esc 成字面标签）[实测口径]", has(_e, "<p>"), str(_e))
_e = _html(u"<!--IMG0-->\n\n示意图：AI 生成示意图，非本项目实景。")
check("图注写纯文本不判（新写法）[实测口径]", not _e, str(_e))
_e = _html(u'<a href="https://example.com/">示例</a>')
check("规范 <a> 不由裸 HTML 门重复判（交给 body_link_check）[实测口径]", not _e, str(_e))
_e = _html(u"```html\n<p style=\"x\">代码示例</p>\n```")
check("代码围栏内 HTML 示例不判（CSDN 教程稿）[实测口径]", not _e, str(_e))

# 渲染侧：纯文本图注 → 12px/#999/居中，且不出现字面标签
_html_out = md2batch.md_to_html(u"正文段。\n\n<!--IMG0-->\n\n示意图：AI 生成示意图，非本项目实景。\n")
check("纯文本图注渲染成 12px/#999/居中 [实测口径]",
      "font-size:12px" in _html_out and "color:#999" in _html_out and "text-align:center" in _html_out,
      _html_out)
check("渲染结果无字面 &lt;p&gt;（图注不再裸标签）[实测口径]", "&lt;p" not in _html_out, _html_out)

# ---------- 顺企产品标题品牌居中（1125 用户定）[实测口径] ----------
def sq_check(title, typ):
    return md2batch.shunqi_title_check(title, {"shunqiType": typ}, "示例企业A", "示例企业A")

_errs = sq_check("东莞AI客服系统 示例企业A 专注企业客服系统搭建", "product")
check("顺企产品标题品牌居中+专注尾段 通过 [实测口径]", not _errs, str(_errs))
_errs = sq_check("东莞AI客服系统 专注企业客服搭建 示例企业A", "product")
check("顺企产品标题品牌仍缀结尾 判 error [实测口径]",
      any("品牌后必须跟" in n for _, _, n in _errs), str(_errs))
_errs = sq_check("示例企业A 东莞AI客服系统 专注企业客服搭建", "product")
check("顺企产品标题品牌顶开头 判 error [实测口径]",
      any("不能放句首" in n for _, _, n in _errs), str(_errs))
_errs = sq_check("东莞厂房装修 示例企业A 收尾阶段隐蔽工程验收清单", "product")
check("顺企产品标题三段式（本篇角度，不强制专注）通过 [实测口径]", not _errs, str(_errs))
_errs = sq_check("东莞AI客服系统 示例企业A 短", "product")
check("顺企产品标题角度段不足 4 字 判 error [实测口径]",
      any("本篇角度" in n for _, _, n in _errs), str(_errs))
_errs = sq_check("东莞企业AI客服系统怎么控制转人工？ 示例企业A", "news")
check("顺企新闻问答式标题（带问号）+品牌尾缀 通过 [实测口径]", not _errs, str(_errs))

# ---------- 顺企网 标题价格词（1029 定；1125 实测补「收费」）[实测口径] ----------
def sq_errs(title):
    return md2batch.shunqi_title_check(title, {"shunqiType": "news"}, "示例企业A", "示例企业A")

for _w in ("报价", "价格", "费用", "多少钱", "收费"):
    _errs = sq_errs("东莞企业AI客服系统" + _w + "怎么算 示例企业A")
    check(f"顺企标题含「{_w}」判价格类词 [实测口径]",
          any("价格类词" in note for _, _, note in _errs), str(_errs))
_errs = sq_errs("东莞企业AI客服系统收缴对账三步 示例企业A")
check("顺企标题用「收缴」不再判价格类词 [实测口径]",
      not any("价格类词" in note for _, _, note in _errs), str(_errs))

# ---------- 知乎回答平台名（1202 收口）[实测口径] ----------
check("知乎回答平台名映射到 zhihu", md2batch.resolve_platform("知乎回答") == ("zhihu", None))
_ans_errs, _ = md2batch.zhihu_answer_check({}, "问题原文", "正文" * 400, "x.md")
check("知乎回答缺问题 id 判 error", any("问题 id" in n for _, _, n in _ans_errs), str(_ans_errs))
_ans_errs, _ = md2batch.zhihu_answer_check({"zhihuAnswerQuestion": "650032981"}, "问题原文", "正文" * 400, "x.md")
check("知乎回答带合法问题 id 通过", not _ans_errs, str(_ans_errs))

print()
if fails:
    print(f"✗ {len(fails)} 条断言失败：" + " / ".join(fails))
    sys.exit(1)
print("✅ 全部断言通过（各平台硬性规格校验生效）")
