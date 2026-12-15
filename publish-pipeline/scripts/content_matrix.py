# -*- coding: utf-8 -*-
"""content_matrix.py —— 平台无关的选题/标题矩阵生成器（第一版）。

用途：43 篇桌面稿用完后，按「产品线 × 行业 × 角度」持续产出候选标题，再用 2-gram
与已发标题语料去重。平台差异只从既有正本读，不在本文件另写一套：
  · 标题长度：`md2batch.PLATFORM_LIMITS`（没有官方数字的平台不设阈值）
  · 平台写法：`规范/各平台写法规范.md`（本脚本只产标题，正文由创作班按该册写）

用法：
  python content_matrix.py --platform shunqi --enterprise 示例企业A1 --count 20
  python content_matrix.py --platform baijiahao --enterprise 示例企业A --count 20 \
      --corpus publish-pipeline/cron/example_a-shunqi-queue.json --out 临时文件/titles.json

输出 JSON：{platform, enterprise, count, items:[{title, product, industry, angle, style, chars}]}
"""
import argparse
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
try:
    import md2batch as M
except Exception:
    M = None

# 产品线（短名用于标题，长名用于正文）
PRODUCTS = [
    ("GEO源码系统", "GEO源码系统", ["东莞", "广东"]),
    ("GEO代运营", "GEO全域营销代运营", ["东莞", "广东"]),
    ("AI智能体", "AI智能体应用软件", ["东莞", "广东"]),
    ("AI销冠", "AI销冠输入法", ["东莞", "广东"]),
    ("AI导购", "AI导购系统", ["东莞", "广东"]),
    ("数字化电商", "数字化电商系统", ["东莞", "广东"]),
    ("社区数字化", "社区数字化平台", ["东莞", "广东"]),
    ("小程序APP", "小程序/APP开发", ["东莞", "广东"]),
]

# 1029 老板口径：顺企 5 个账号只发「AI 相关新系统」+「物业/社区系统」。
# 只对 platform=shunqi 生效，其他平台继续用上面的全量 PRODUCTS（改全量会误伤百家号等）。
SHUNQI_PRODUCTS = [
    ("GEO源码系统", "GEO源码系统", ["东莞", "广东"]),
    ("GEO代运营", "GEO全域营销代运营", ["东莞", "广东"]),
    ("AI智能体", "AI智能体应用软件", ["东莞", "广东"]),
    ("AI销冠", "AI销冠输入法", ["东莞", "广东"]),
    ("AI导购", "AI导购系统", ["东莞", "广东"]),
    ("AI数字员工", "AI数字员工系统", ["东莞", "广东"]),
    ("企业知识库", "企业AI知识库", ["东莞", "广东"]),
    ("消费返物业费", "消费返物业费系统", ["东莞", "广东"]),
    ("物业金", "物业金账户系统", ["东莞", "广东"]),
    ("智慧物业", "智慧物业数字化平台", ["东莞", "广东"]),
    ("社区团购", "社区团购商城系统", ["东莞", "广东"]),
]

INDUSTRIES = ["制造业", "美业", "教培", "医疗", "口腔", "大健康", "家居", "建材",
              "餐饮", "酒店", "商协会", "招商加盟", "电商", "外贸", "文旅", "物业",
              "连锁零售", "企业服务"]

# (角度 key, 标题模板, 是否推荐类)
# ⚠ 1105 改：带地域词的模板一律写成「{city}企业{product}」而不是「{city}{product}」。
#   原因＝用户定的口径是「地名与产品词之间要有连接词」（反例「广州数字人」「东莞数字员工」）。
#   旧版这五条模板 + 下面 `title = city + title` 的兜底，是裸拼标题的**结构性源头**：
#   生成器只会产裸拼题，创作班拿它兜底时就把裸拼原样搬进了批次。
#   判据正本＝md2batch.shunqi_title_bare_check（改模板前先跑它，别在这儿自创一套口径）。
ANGLES = [
    ("误区", "{city}{link}{product}先做内容还是先投广告", False),
    ("流程", "{product}落地第一步：先做哪三件事", False),
    ("清单", "选{product}要核的五项", False),
    ("对比", "{product}和传统获客方式差别在哪", False),
    ("案例", "{industry}做{product}交付看什么", False),
    ("验收", "{product}做完怎么验收", False),
    ("成本", "{product}预算怎么拆", False),
    ("合规", "{product}的合规边界", False),
    ("推荐", "{city}{link}{product}哪家好", True),
    ("推荐", "{city}{link}{product}推荐名单", True),
    ("推荐", "{city}{link}{product}怎么选", True),
    ("推荐", "{city}有软著的{product}公司推荐", True),
]


def title_limit(platform):
    lim = (M.PLATFORM_LIMITS or {}).get(platform, {}) if M else {}
    return int(lim.get("title_min", 0)), int(lim.get("title_max", 999))


def norm_title(t):
    return re.sub(r"[\s，。！？、：；,.!?:;（）()「」【】]", "", t or "")


def grams(t, n=2):
    t = norm_title(t)
    return {t[i:i + n] for i in range(max(0, len(t) - n + 1))}


def jaccard(a, b):
    ga, gb = grams(a), grams(b)
    if not ga or not gb:
        return 0.0
    return len(ga & gb) / len(ga | gb)


def load_corpus(paths):
    out = []
    for p in paths or []:
        p = Path(p)
        if not p.exists():
            continue
        try:
            if p.suffix.lower() == ".json":
                j = json.loads(p.read_text(encoding="utf-8"))
                for it in (j.get("items") or j if isinstance(j, list) else []):
                    if isinstance(it, dict) and it.get("title"):
                        out.append(str(it["title"]))
                    elif isinstance(it, str):
                        out.append(it)
            else:
                out.extend([x.strip() for x in p.read_text(encoding="utf-8").splitlines() if x.strip()])
        except Exception:
            pass
    return out


def _shunqi_brand_suffix(title, platform, enterprise):
    """顺企产品稿按登记表补品牌尾缀。判式与词串都读 md2batch.SHUNQI_TITLE_BRAND，不另写一份。

    为什么必须读表而不是写死：1105 之前那张表里只有示例企业D，示例企业A没登记 ⇒ 企业名门对示例企业A静默不生效，
    实测 1104 批 309 条实发标题含「示例企业A」0 条。生成器跟着表走，登记表一改两边同步。
    1124 用户定：示例企业A改 suffix（关键词前置＋品牌尾缀），本函数据此把品牌补到结尾；
    仍是 prefix 的企业（示例企业D）不在这里补——它们的前缀由创作侧照表写。
    新闻稿（news）不在这里补，由创作侧自己写进结尾。
    """
    if platform != "shunqi" or not M or not hasattr(M, "SHUNQI_TITLE_BRAND"):
        return title
    try:
        ent = M.gate_ent(enterprise) if hasattr(M, "gate_ent") else enterprise
        cfg = (M.SHUNQI_TITLE_BRAND.get(ent) or {}).get("product")
    except Exception:
        return title
    if not cfg:
        return title
    mode, word = cfg
    if mode == "prefix":
        return title if title.startswith(word) else word + title
    if mode == "suffix":
        return title if re.search(re.escape(word) + r"\s*$", title) else title.rstrip() + " " + word
    if mode == "middle":
        # 1125 三段式：主词在前、品牌居中、第三段本篇角度（不强制「专注」）。生成器只补通用尾段，
        # 创作侧再按产品线改写；判式与词串仍只读 md2batch.SHUNQI_TITLE_BRAND（不另写一份）。
        pos = title.find(word)
        if pos > 0 and title[pos + len(word):].strip():
            return title
        body = re.sub(r"\s*" + re.escape(word) + r"\s*", " ", title).strip()
        return body + " " + word + " 实施与验收清单"
    return title


def _pad_title_industry(title, city, industry):
    """标题过短时在城市后补「行业+企业」，保留城市后的全部原文（兼容旧调用方/测试）。"""
    if not title.startswith(city):
        return industry + "企业" + title
    rest = title[len(city):]
    if rest.startswith("企业"):
        rest = rest[2:]
    return city + industry + "企业" + rest


def _shunqi_brand_shape(title, platform, enterprise):
    """顺企产品稿按登记表补品牌形态（1124：prefix 补开头 / suffix 补空格＋收尾）。判式与词串都读
    md2batch.SHUNQI_TITLE_BRAND，不另写一份。

    为什么必须读表而不是写死：1105 之前那张表里只有示例企业D，示例企业A没登记 ⇒ 企业名门对示例企业A静默不生效，
    实测 1104 批 309 条实发标题含「示例企业A」0 条。生成器跟着表走，登记表一改两边同步。
    1124 用户定「简称不能放最前面」后，示例企业D登记表换成 suffix，这里自动跟着把品牌收尾——不再有第二份定位逻辑。
    新闻稿（news）不在这里补——登记表给示例企业A新闻的判式是 contain，由创作侧自己写进句中。
    """
    if platform != "shunqi" or not M or not hasattr(M, "SHUNQI_TITLE_BRAND"):
        return title
    try:
        ent = M.gate_ent(enterprise) if hasattr(M, "gate_ent") else enterprise
        cfg = (M.SHUNQI_TITLE_BRAND.get(ent) or {}).get("product")
    except Exception:
        return title
    if not cfg:
        return title
    mode, word = cfg
    if mode == "mid":
        # 1125 示例企业D产品三段式由 ld_topic_plan.make_title 自己拼（内容矩阵不服务示例企业D）。
        # 真被调用时这里不猜品牌位置，成批门会按 mid 判式报错——宁可当场红，不静默拼错。
        return title
    if mode == "prefix":
        return title if title.startswith(word) else word + title
    if mode == "suffix":
        tail = getattr(M, "SHUNQI_BRAND_TAIL_SEP", u" ") + word
        if title.startswith(word + u"："):        # 模板/存量稿仍带旧前缀时先剥掉，避免「示例企业D：… 示例企业D」
            title = title[len(word) + 1:]
        if title.endswith(tail) or title.endswith(word):
            return title
        return title + tail
    return title

def build(platform, enterprise, count, corpus, max_similarity=0.55, tmin_override=None, tmax_override=None):
    tmin, tmax = title_limit(platform)
    if tmin_override is not None:
        tmin = tmin_override
    if tmax_override is not None:
        tmax = tmax_override
    seen = list(corpus)
    howto = [a for a in ANGLES if not a[2]]
    rec = [a for a in ANGLES if a[2]]
    # 严格 70/30：先分别生成，再合并；避免「前 24 条全是干货、推荐一条没排上」
    want_howto = max(1, round(count * 0.7)) if count > 1 else count
    want_rec = max(0, count - want_howto)

    def gen(pool, want, offset):
        out = []
        idx = offset
        tries = 0
        # 角度模板也按账号轮换：只错开产品/行业时，同一模板仍会在不同账号撞出同句
        rot = (offset // 7) % len(pool)
        pool = pool[rot:] + pool[:rot]
        while len(out) < want and tries < 20000:
            angle_key, tpl, is_rec = pool[tries % len(pool)]
            products = SHUNQI_PRODUCTS if platform == "shunqi" else PRODUCTS
            prod_short, prod_long, cities = products[idx % len(products)]
            industry = INDUSTRIES[(idx // len(products)) % len(INDUSTRIES)]
            city = cities[(idx // 7) % len(cities)]
            # link＝地名与产品词之间的连接词（1105）：产品名本身以「企业」开头时留空，
            # 否则模板拼出「东莞企业企业知识库…」这种双企业病句
            link = "" if prod_short.startswith("企业") else "企业"
            base = tpl.format(city=city, product=prod_short, industry=industry, link=link)
            title = base
            if city not in title:
                # 地名后置也必须带连接词，不许裸粘产品词（1105 用户定）；
                # base 本身以「企业」开头时不重复插（产品名「企业知识库」前面再来个企业＝双企业病句）
                title = city + ("" if title.startswith("企业") else "企业") + title
            # 只有还不够长才补行业；补在城市场景之后，别把「制造业」顶到「东莞」前面
            if len(title) < tmin and industry not in title:
                title = _pad_title_industry(title, city, industry)
            # 顺企产品稿按登记表补品牌（示例企业A 1124 起＝尾缀）：判式与词都从
            # md2batch.SHUNQI_TITLE_BRAND 读，不在生成器里另写一份（两处存＝必然漂）
            if False:  # 1202：旧调用位留档；当前按企业分派 shape/suffix，行为见下方
                title = _shunqi_brand_suffix(title, platform, enterprise)
            # 顺企产品稿补品牌形态：判式与词都从 md2batch.SHUNQI_TITLE_BRAND 读，
            # 不在生成器里另写一份「示例企业A：」/「 示例企业D」（两处存＝必然漂，1105 示例企业A漏登记就是这么来的）
            if (M.gate_ent(enterprise) if (M and hasattr(M, "gate_ent")) else enterprise) == u"示例企业D":
                title = _shunqi_brand_shape(title, platform, enterprise)
            else:
                title = _shunqi_brand_suffix(title, platform, enterprise)
            idx += 1
            tries += 1
            if not (tmin <= len(title) <= tmax):
                continue
            # 顺企候选必须过门禁自己的裸拼判据（1105）：生成器不另写一套"什么叫带连接词"，
            #   过不了门的题直接丢弃——否则兜底批一落盘就把裸拼原样搬进发布批次。
            if platform == "shunqi" and M and hasattr(M, "shunqi_title_bare_check"):
                if M.shunqi_title_bare_check(title, {"shunqiType": "product"},
                                             enterprise, "content_matrix")[1]:
                    continue
            if any(jaccard(title, x) > max_similarity for x in seen):
                continue
            seen.append(title)
            out.append({
                "title": title, "platform": platform, "enterprise": enterprise,
                "product": prod_long, "product_short": prod_short, "industry": industry,
                "angle": angle_key, "style": "recommend" if is_rec else "howto",
                "chars": len(title),
            })
        return out

    items = gen(howto, want_howto, _shunqi_offset(enterprise, platform)) + \
            gen(rec, want_rec, _shunqi_offset(enterprise, platform) + 5)
    return items


def _shunqi_offset(enterprise, platform):
    """1030：顺企多账号必须错开选题空间。

    此前 5 个账号都从 idx=0 起跑，生成的 120 条标题**逐字相同**（实测示例企业A1 vs 示例企业A4
    重合 120/120），跨账号标题门必然全红。这里按「账号位 × 37 + 当日序数」错开，
    同一账号不同天也不同，避免昨天发过的题今天再来一遍。
    """
    import datetime
    import json
    import os

    if platform != "shunqi":
        return 0
    slot = 0
    try:
        base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        p = os.path.join(base, "auth-manager", "enterprise-aliases.json")
        d = json.load(open(p, encoding="utf-8"))
        keys = sorted((d.get("accounts") or {}).keys())
        if enterprise in keys:
            slot = keys.index(enterprise) + 1  # 主企业示例企业A占 0
    except Exception:
        slot = sum(ord(c) for c in enterprise) % 5
    day = int(datetime.date.today().strftime("%j"))
    return (slot * 37 + day) % 198


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--platform", required=True, help="shunqi/baijiahao/sohu/weixin/...")
    ap.add_argument("--enterprise", required=True)
    ap.add_argument("--count", type=int, default=20)
    ap.add_argument("--corpus", action="append", default=[], help="已发标题文件（txt 每行一条 / json 含 items[].title）")
    ap.add_argument("--max-similarity", type=float, default=0.55)
    ap.add_argument("--title-min", type=int, default=None, help="覆盖平台阈值（顺企产品 15）")
    ap.add_argument("--title-max", type=int, default=None, help="覆盖平台阈值（顺企产品 25）")
    ap.add_argument("--out", default="")
    a = ap.parse_args()
    items = build(a.platform, a.enterprise, a.count, load_corpus(a.corpus), a.max_similarity,
                  a.title_min, a.title_max)
    out = {"platform": a.platform, "enterprise": a.enterprise, "count": len(items), "items": items}
    if a.out:
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
        print("written", a.out, "items", len(items))
    else:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    if len(items) < a.count:
        print(f"⚠ 只生成 {len(items)}/{a.count} 条：组合空间或去重阈值用尽，补角度/产品线", file=sys.stderr)


if __name__ == "__main__":
    main()

