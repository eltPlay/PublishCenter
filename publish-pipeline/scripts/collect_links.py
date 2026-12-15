# -*- coding: utf-8 -*-
"""
collect_links.py —— 发布收尾的「链接汇总表」生成器（0916 用户定规则）。

规则出处：AGENTS.md「发布术语与发布前确认规则」——
**任何企业、任何平台发布完成后，收尾必须把本篇链接汇总成一张表直观展现**。
本脚本是这条规则的机器执行入口：读 `publish-pipeline/input/<批次>.json`（拿标题/平台）
＋ `publish-pipeline/progress.json`（拿管线真正落盘的 url），按平台**推导对外可见的链接形态**，
输出一张可直接贴给用户看的 Markdown 表。

为什么必须做「链接形态推导」而不是直接把 url 抄出来：
  progress.json 里的 url 是**管线停在哪一页**，不等于**对外可点的公开链接**。
  最典型的是微信公众号——`--draft` 模式下 url 是后台编辑页（`…appmsg_edit&appmsgid=…`），
  **草稿没有公开链接**，群发后才产生 `https://mp.weixin.qq.com/s/…`。
  把管理页链接当公开链接贴出去，等于给用户一个打不开的东西（这条已写进 AGENTS.md）。

用法：
  python collect_links.py --batch example_b-260916
  python collect_links.py --batch example_b-260916 --outlinks 临时文件/links_0916.md
  python collect_links.py --files input/example_b-260916-weixin.json,input/example_b-260916-weibo.json
  python collect_links.py --batch example_b-260916 --json          # 机器可读
  python collect_links.py --batch example_b-260916 --table         # 输出 Markdown 表格（默认是纯文本清单）
  python collect_links.py --batch example_b-260916 --require-all   # 有缺项则退出码 1（当门禁用）
  python collect_links.py --batch example_b-260916 --wx-links 临时文件/wx_pub.json
        # 把公众号【已群发】的公开链接并进来（群发后才有 /s/ 链接）。
        # 该 JSON 由 scripts/fetch-weixin-published-links.js --json 生成，形如 {"<appmsgid>": "<url>"}。

⚠ **输出默认是纯文本清单、链接不套 Markdown 超链接**（0916 用户定：要能直接复制粘贴）。
   要表格加 `--table`，表格里的链接列同样是裸 URL，不是 [文字](url)。

退出码：0 正常；1 = `--require-all` 且存在「批次里有、progress 里没有」的篇目（=没跑或失败）。
"""
import argparse
import glob
import io
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
INPUT = os.path.join(ROOT, "publish-pipeline", "input")
PROGRESS = os.path.join(ROOT, "publish-pipeline", "progress.json")

# 平台 key → 展示名。**0920 起运行时向 auth-manager/platforms.js 取数**，不再手抄一份：
# 这份表同时驱动输出里的平台列名与排序，漂了就等于收尾汇总表少一行/错一行，而它是发布收尾的强制交付物。
# ⚠ 抽不到就报错退出，绝不静默退回手抄表（宁停不错——AGENTS.md「配置类静默降级」那条）。
def _load_platform_labels():
    src_path = os.path.join(ROOT, "publish-pipeline", "auth-manager", "platforms.js")
    with open(src_path, encoding="utf-8") as fh:
        src = fh.read()
    out = {}
    for m in re.finditer(r"^  ([A-Za-z0-9_]+): \{\s*$", src, re.M):
        seg = src[m.end(): m.end() + 400]
        lm = re.search(r"label:\s*'([^']+)'", seg)
        if lm:
            out[m.group(1)] = lm.group(1)
    return out


NAMES = _load_platform_labels()
_missing = [k for k in ["weixin", "baijiahao", "bilibili", "weibo", "toutiao", "csdn", "sohu",
                        "zhihu", "shunqi", "yidian", "netease", "xiaohongshu", "kuaishou",
                        "douyin", "channels"] if k not in NAMES]
if _missing:
    raise SystemExit("❌ 从 platforms.js 抽不到这些平台的 label：%s —— 文件结构变了就同步改 _load_platform_labels 的正则，别恢复手抄表" % "/".join(_missing))
ORDER = ["weixin", "baijiahao", "bilibili", "weibo", "toutiao", "csdn", "sohu", "zhihu",
         "shunqi", "yidian", "netease", "xiaohongshu", "kuaishou", "douyin", "channels"]


def _norm_title(s):
    """1026: titles coming back from the weixin publish list can differ from the batch title by
    punctuation/whitespace only (full-width vs half-width comma, trailing question mark, a space).
    Exact-key lookup then misses and the row stays "draft" even though the article is published."""
    return re.sub(r"[\s，,。.、：:；;！!？?\"'“”‘’（）()《》〈〉【】\[\]—\-~·]+", "", s or "")


def derive(platform, url, mode, title=None, wxmap=None, sohumap=None):
    """把 progress.json 的 url 推导成 (对外链接 | None, 备注)。

    ⚠ 公众号的 wxmap 是**按标题**索引的，不是按 appmsgid：草稿阶段的 appmsgid（如 100002368）
      与群发后发表记录里的 appmsgid（如 2247486036）**不是同一个编号空间**，按 id 映射必然失配
      （0916 实测踩过）。标题匹配对本用途足够稳——同批标题重复本身就不合规。
    """
    url = url or ""
    if platform == "weixin":
        m = re.search(r"appmsgid=(\d+)", url)
        aid = m.group(1) if m else "?"
        # 群发后才有公开链接：先看调用方给的「已群发链接」映射（标题 -> /s/ 链接）
        if wxmap and title and wxmap.get(title):
            return wxmap[title], "已群发（公开链接取自后台发表记录）"
        if wxmap and title:
            nt = _norm_title(title)
            for k, v in wxmap.items():
                if _norm_title(k) == nt:
                    return v, "已群发（公开链接取自后台发表记录，标题按归一化匹配）"
        if mode == "draft":
            # 草稿：管理页不是公开链接，必须如实标注，别让用户点了打不开
            return None, "草稿·未群发，无公开链接（appmsgid=%s；群发后用 fetch-weixin-published-links.js 取 /s/ 链接）" % aid
        return url, "已群发"
    if platform == "baijiahao":
        m = re.search(r"id=(\d+)", url)
        if m:
            # /s?id= 与 /builder/rc/edit?article_id= 都能归一到公开页
            pub = "https://baijiahao.baidu.com/s?id=%s" % m.group(1)
            if mode == "draft":
                return None, "草稿·未发布（article_id=%s，发布后公开页为 %s）" % (m.group(1), pub)
            return pub, ""
        return None, "链接形态未识别：%s" % url
    if platform == "bilibili":
        m = re.search(r"/read/(cv\d+)", url)
        return (url, "") if m else (None, "链接形态未识别：%s" % url)
    if platform == "weibo":
        m = re.search(r"weibo\.com/\d+/([A-Za-z0-9]+)", url)
        if m:
            return url, "⚠ 对外可见性须用**访客视角**单独验（作者视角是假阳性）"
        return None, "链接形态未识别：%s" % url
    if platform == "sohu":
        # 0917 用户指出：搜狐**有**对外文章页 https://www.sohu.com/a/<newsId>_<accountId>。
        # 适配器 0917 起直接把该链接落盘（旧批次落的是后台管理页），旧批次用
        # `fetch-sohu-published-links.js <企业> --json` 取后台内容列表接口再经 --sohu-links 回填。
        if sohumap and title and sohumap.get(title):
            return sohumap[title], "已发布（公开链接取自后台内容列表）"
        m = re.search(r"sohu\.com/a/(\d+)_(\d+)", url)
        if m:
            return url, ""
        return None, ("后台页·未取到公开链接（跑 `fetch-sohu-published-links.js <企业> --json` "
                      "后用 --sohu-links 回填）：%s" % (url or "—"))
    if platform == "shunqi":
        # 0924 实测订正：顺企网**有**单篇公开链接——产品 <城市子域>.11467.com/info/<ID>.htm、
        # 新闻 <商铺子域>.11467.com/news/<ID>.asp，适配器已改把行里的 href 直接落盘。
        # 旧批次（0924 之前）落的仍是后台列表页，那类只能进后台逐条取。
        if re.search(r"11467\.com/(info|news)/\d+\.(htm|asp)", url):
            return url, ""
        return None, ("后台列表页·旧批次未落单篇链接（0924 起适配器会落，形态 "
                      "<城市>.11467.com/info/<ID>.htm）：%s" % (url or "—"))
    if platform in ("yidian", "netease", "channels", "douyin", "kuaishou"):
        return None, "后台页（该平台未取得单篇对外链接形态）：%s" % (url or "—")
    # 其余（csdn/sohu/zhihu/toutiao/xiaohongshu 等）落盘的通常就是文章页
    if url.startswith("http"):
        return url, ""
    return None, "无链接：%s" % (url or "—")


def load_progress():
    with io.open(PROGRESS, encoding="utf-8") as f:
        return json.load(f)


# 1106: id -> title 索引。批次文件有两种结构（示例企业A顶层数组 / 其他 {items:[...]}），
# 条目 id 也有全串（yy261105-shunqi-cfa4d5）与尾段（cfa4d5）两种引用法，两种都建。
def build_id_title_index():
    idx = {}
    try:
        names = os.listdir(INPUT)
    except OSError:
        return idx
    for fn in names:
        if not fn.endswith(".json"):
            continue
        try:
            with io.open(os.path.join(INPUT, fn), encoding="utf-8") as fh:
                j = json.load(fh)
        except Exception:
            continue
        for it in (j if isinstance(j, list) else (j.get("items") or [])):
            if not it or not it.get("id") or not it.get("title"):
                continue
            idx[str(it["id"])] = it["title"]
            m = re.search(r"([0-9a-f]{6,})$", str(it["id"]))
            if m:
                idx[m.group(1)] = it["title"]
    return idx


# 1106: --date-seg 数据源。progress key 形如「企业:yy<yymmdd>-<平台>-<id尾段>:<平台>」，
# 日期段在 key 里、不随批次裁剪丢——这是跨零点/滚动批次的稳定全集。
def collect_by_dateseg(prog, dateseg):
    id2title = build_id_title_index()
    rows = []
    for k in prog:
        if (":" + dateseg + "-") not in k:
            continue
        ent = k.split(":")[0]
        plat = k.rsplit(":", 1)[1]
        rec = prog[k]
        kid = k.split(":")[1] if ":" in k else ""
        tail = (re.search(r"([0-9a-f]{6,}):[^:]*$", k) or [None, ""])[1]
        title = id2title.get(kid) or id2title.get(tail) or ""
        link, note = derive(plat, rec.get("url"), rec.get("mode"), title or None)
        if not title:
            note = (note + "；" if note else "") + "标题随批次裁剪，未配到"
        rows.append({"platform": plat, "title": title, "id": tail or kid,
                     "status": rec.get("status"), "mode": rec.get("mode"),
                     "link": link, "note": note, "ent": ent})
    return rows


def main():
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("--batch", help="批次名前缀，匹配 publish-pipeline/input/<批次名>*.json")
    ap.add_argument("--files", help="显式批次 json 路径，逗号分隔")
    # 1106 用户定：--date-seg yy<yymmdd> 按 progress key 的日期段导出（跨零点/滚动批次
    # 的全集口径）。为什么需要它：发布循环会把已发条目从批次文件里裁掉，跨天后
    # --batch/--files 必然漏篇目（1105 实测 281 篇只配到 51 条批次条目）。
    ap.add_argument("--date-seg", dest="dateseg", help="按 progress key 日期段导出一天的全量，如 yy261105")
    ap.add_argument("--enterprise", help="只保留该企业的篇目")
    ap.add_argument("--json", action="store_true", help="输出 JSON 而不是文本")
    ap.add_argument("--plain", action="store_true", help="输出纯文本清单（默认就是表格）")
    ap.add_argument("--table", action="store_true", help="(默认即表格，此开关保留兼容)")
    ap.add_argument("--outlinks", help="把结果另存到该文件")
    ap.add_argument("--title", default="", help="配合 --outlinks：文件顶部写入该标题行（引擎别再自己转写）")
    ap.add_argument("--wx-links", dest="wxlinks", help='公众号已群发链接 JSON（{"<appmsgid>": "<url>"}）')
    ap.add_argument("--sohu-links", dest="sohumap", help='搜狐公开链接 JSON（{"<标题>": "https://www.sohu.com/a/…"}，由 fetch-sohu-published-links.js --json 生成）')
    ap.add_argument("--require-all", action="store_true", help="有缺项时退出码 1")
    a = ap.parse_args()

    wxmap = {}
    if a.wxlinks:
        wp = a.wxlinks if os.path.isabs(a.wxlinks) else os.path.join(ROOT, a.wxlinks)
        try:
            wxmap = {str(k): v for k, v in json.load(io.open(wp, encoding="utf-8")).items()}
        except Exception as e:
            print("警告：--wx-links 读取失败（%s），公众号列将保持草稿状态" % e, file=sys.stderr)

    sohumap = {}
    if a.sohumap:
        sp = a.sohumap if os.path.isabs(a.sohumap) else os.path.join(ROOT, a.sohumap)
        try:
            sohumap = {str(k): v for k, v in json.load(io.open(sp, encoding="utf-8")).items()}
        except Exception as e:
            print("警告：--sohu-links 读取失败（%s），搜狐列将保持后台页标注" % e, file=sys.stderr)

    if a.files:
        paths = [p if os.path.isabs(p) else os.path.join(ROOT, p) for p in a.files.split(",")]
    elif a.batch:
        paths = sorted(glob.glob(os.path.join(INPUT, a.batch + "*.json")))
    else:
        paths = []
        if not a.dateseg:
            ap.error("必须给 --batch、--files 或 --date-seg")
    if not paths and not a.dateseg:
        print("没找到批次文件", file=sys.stderr)
        return 1

    prog = load_progress()
    rows, missing = [], []
    if a.dateseg:
        rows = collect_by_dateseg(prog, a.dateseg)
        rows.sort(key=lambda r: (r.get("ent") or "", ORDER.index(r["platform"]) if r["platform"] in ORDER else 99, r["title"] or r["id"] or ""))
    # 去重键用 (企业, 平台, 标题) 而不是 id：
    #  ①批次名前缀会同时命中「总文件」和「按平台拆的文件」（example_b-260916.json 与 …-weixin.json）；
    #  ②「原地更新已有草稿」的修正批次（如 …-weixin-coverfix.json）刻意用了**新 id**（沿用旧 id 会被
    #    progress 的「跳过已完成」略过），若按 id 去重，同一篇文章会被打印两遍（0916 实测）。
    # 同批标题重复本身不合规（标题唯一性有门禁），所以按标题收敛是安全的。
    seen = set()
    for p in (paths if not a.dateseg else []):
        with io.open(p, encoding="utf-8") as f:
            items = json.load(f)
        for it in items:
            ent = it.get("enterprise") or ""
            if a.enterprise and ent != a.enterprise:
                continue
            for plat in it.get("platforms") or []:
                dedup = (ent, plat, it.get("title"))
                if dedup in seen:
                    continue
                seen.add(dedup)
                rec = prog.get("%s:%s:%s" % (ent, it.get("id"), plat))
                if not rec:
                    missing.append((plat, it.get("title"), it.get("id")))
                    rows.append({"platform": plat, "title": it.get("title"), "id": it.get("id"),
                                 "status": "未跑/失败", "link": None, "note": "progress.json 无记录"})
                    continue
                link, note = derive(plat, rec.get("url"), rec.get("mode"), it.get("title"), wxmap, sohumap)
                rows.append({"platform": plat, "title": it.get("title"), "id": it.get("id"),
                             "status": rec.get("status"), "mode": rec.get("mode"),
                             "link": link, "note": note})

    rows.sort(key=lambda r: (ORDER.index(r["platform"]) if r["platform"] in ORDER else 99, r["title"] or ""))
    if a.json:
        sys.stdout.write(json.dumps(rows, ensure_ascii=False, indent=2) + "\n")
    else:
        out = io.StringIO()
        if a.plain:
            # 纯文本清单：链接单独一行、裸 URL（加 --plain 时用）
            for i, r in enumerate(rows, 1):
                name = NAMES.get(r["platform"], r["platform"])
                out.write("%d. [%s] %s\n" % (i, name, r["title"]))
                out.write("   %s\n" % (r["link"] if r["link"] else "（无公开链接）"))
                if r["note"]:
                    out.write("   备注：%s\n" % r["note"])
                out.write("\n")
        else:
            # 默认：Markdown 表格（0916 用户定「还是表格形式」）。⚠ 链接列放**裸 URL**，
            # 不套 [文字](url)——用户要能直接复制粘贴（同日早先的要求，两条同时成立）。
            out.write("| # | 平台 | 标题 | 链接 | 备注 |\n|---|---|---|---|---|\n")
            for i, r in enumerate(rows, 1):
                name = NAMES.get(r["platform"], r["platform"])
                out.write("| %d | %s | %s | %s | %s |\n" % (i, name, r["title"], r["link"] or "—", r["note"]))
        txt = out.getvalue()
        sys.stdout.write(txt)
        if a.outlinks:
            # ⚠ 1014 教训：引擎捕获 stdout 再转写文件会吞换行（整表挤成一行）。
            # 正确用法＝直接 --outlinks 让本脚本落盘，配 --title 一次写全，引擎别再碰内容。
            dst = a.outlinks if os.path.isabs(a.outlinks) else os.path.join(ROOT, a.outlinks)
            head = ("# %s\n\n" % a.title if a.title else "")
            src = ("--date-seg " + a.dateseg) if a.dateseg else ("--batch " + (a.batch or "?"))
            meta = "> 数据源：%s　生成：collect_links.py %s（裸 URL，逐篇一行）\n\n" % (a.dateseg or a.batch or "?", src)
            with io.open(dst, "w", encoding="utf-8") as f:
                f.write(head + meta + txt)
            sys.stdout.write("已写出：%s\n" % dst)

    if missing:
        sys.stderr.write("\n⚠ %d 项在 progress.json 中无记录（没跑或失败）：\n" % len(missing))
        for plat, title, iid in missing:
            sys.stderr.write("   - [%s] %s (%s)\n" % (NAMES.get(plat, plat), title, iid))
        if a.require_all:
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
