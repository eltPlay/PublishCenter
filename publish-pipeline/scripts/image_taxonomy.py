# -*- coding: utf-8 -*-
"""配图品类 · 单一判定核心（1210 重构，取代散在 check_site_images.py 与 img_text_match.py 的两份实现）。

为什么要有这个模块（1209–1210 两次客户点名之后）：
  1. 同一件事（安全套/润滑液/香薰机图不能配玩具稿）在官网门与 GEO 门各写一份，
     一份改了另一份没改就漂；12-10 只修了媒体侧，官网侧仍按旧口径，就是活例子。
  2. 官网门 `dir_of(path, root)` 用「相对某个硬编码图库根的第一段」认目录，
     图一旦放在 展会公益-*/ 测评素材-*/ 临时文件/ 等根外位置，品类直接认成 None ⇒ 静默放行。
  3. GEO 稿的路径可能带 `推广图-YYYYMMDD/` 前缀，旧逻辑把归属认成池子名 ⇒ 点名与通用款判据失效。

判据数据面仍是各企业 `配图标签.json` 的「配图品类」：
  目录品类 / 文件品类 / 品类触发词 / 专属品类 / 忽略目录。
本模块不写死任何企业或词表，只负责：路径归一 → 品类解析 → 主题词统计 → 违规说明。

用法（排障/审计）：
  python publish-pipeline/scripts/image_taxonomy.py --enterprise 企业配图/示例企业F --check
  python publish-pipeline/scripts/image_taxonomy.py --enterprise 企业配图/示例企业F --payload x.json
退出码：0 通过；1 有违规或配置问题。
"""
import argparse
import io
import json
import os
import re
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# 池根/批次根：路径里出现这些前缀时，即使目录没登记也要保留「根/文件」两段，
# 让「文件品类」里按 `根/文件名` 写的例外能命中；否则只留文件名，避免拿错父目录。
POOL_ROOTS = (u"推广图-", u"产品图-", u"测评素材-", u"素材库-", u"案例-")


def _parts(path):
    return [p for p in str(path or "").replace("\\", "/").split("/") if p and p != "."]


def _clean_key(key):
    return str(key or "").replace("\\", "/").strip("/")


class Taxonomy(object):
    def __init__(self, dir_cat, file_cat, triggers, exclusive, ignore, pool_root=None):
        self.dir_cat = dict(dir_cat or {})
        self.file_cat = {_clean_key(k): v for k, v in (file_cat or {}).items()}
        self.triggers = {k: [str(x) for x in (v or [])] for k, v in (triggers or {}).items()}
        self.exclusive = [str(x) for x in (exclusive or [])]
        self.ignore = set(str(x) for x in (ignore or []))
        self.pool_root = pool_root
        self._by_base = None

    # ---------- 路径 → 池内相对路径 ----------
    def pool_rel(self, path):
        parts = _parts(path)
        if not parts:
            return u""
        # 绝对路径：企业配图/<企业>/ 之前的部分一律丢掉
        if u"企业配图" in parts:
            i = parts.index(u"企业配图")
            if len(parts) > i + 2:
                parts = parts[i + 2:]
        # 从深到浅找已登记目录；命中就只保留它及之后（最贴近文件的品类目录）
        for i in range(len(parts) - 2, -1, -1):
            if parts[i] in self.dir_cat or parts[i] in self.ignore:
                return u"/".join(parts[i:])
        # 没有已登记目录：保留池根起的相对路径（文件品类例外用），否则只留文件名
        for i, seg in enumerate(parts):
            if any(seg.startswith(r) for r in POOL_ROOTS):
                return u"/".join(parts[i:])
        return parts[-1]

    # ---------- 路径 → 品类 ----------
    def category(self, path):
        rel = self.pool_rel(path)
        if not rel:
            return None
        if rel in self.file_cat:
            return self.file_cat[rel]
        parts = rel.split("/")
        for i in range(len(parts) - 2, -1, -1):
            if parts[i] in self.dir_cat:
                return self.dir_cat[parts[i]]
        # 兜底：同名文件在整库只对应一个品类时按文件名认（治 images 只写裸文件名）
        if self._by_base is None:
            self._by_base = {}
            if self.pool_root and os.path.isdir(self.pool_root):
                for cur, _dirs, names in os.walk(self.pool_root):
                    for n in names:
                        if not n.lower().endswith((".jpg", ".jpeg", ".png", ".webp")):
                            continue
                        cat = self._category_by_dirparts(os.path.relpath(cur, self.pool_root))
                        if cat:
                            self._by_base.setdefault(n, set()).add(cat)
        cats = self._by_base.get(parts[-1]) if self._by_base else None
        return list(cats)[0] if cats and len(cats) == 1 else None

    def _category_by_dirparts(self, rel_dir):
        for seg in reversed(_parts(rel_dir)):
            if seg in self.dir_cat:
                return self.dir_cat[seg]
        return None

    # ---------- 正文/标题 → 提到的品类 ----------
    def subject_categories(self, title):
        """标题点名的品类（官网旧口径：主题品类只看标题）。"""
        t = title or u""
        return {c for c, words in self.triggers.items() if any(w in t for w in words)}

    def body_mentions(self, html):
        body = re.sub(r"\s+", u"", re.sub(r"<[^>]+>", u"", html or u""))
        return {c: sum(body.count(w) for w in words) for c, words in self.triggers.items()}

    def exclusive_ok(self, title, html):
        """主题就是该品类：标题点名，或正文至少提两次（顺带列一次不算）。"""
        subj = self.subject_categories(title)
        body = self.body_mentions(html)
        return {c for c in self.exclusive if c in subj or body.get(c, 0) >= 2}


def load(tags_path):
    """读 配图标签.json 的「配图品类」；缺该段返回 None（机制待命，绝不猜）。"""
    try:
        d = json.load(io.open(tags_path, encoding="utf-8"))
    except Exception:
        return None
    cat = (d or {}).get(u"配图品类") or {}
    if not cat.get(u"目录品类"):
        return None
    pool_root = os.path.join(os.path.dirname(tags_path), u"推广图-20261030")
    if not os.path.isdir(pool_root):
        pool_root = os.path.dirname(tags_path)
    return Taxonomy(cat[u"目录品类"], cat.get(u"文件品类"), cat.get(u"品类触发词"),
                    cat.get(u"专属品类"), cat.get(u"忽略目录"), pool_root=pool_root)


def for_enterprise(ent_dir):
    return load(os.path.join(ent_dir, u"配图标签.json"))


def exclusive_violations(title, html, image_paths, tax):
    """专属品类图越界（结构：{'code','category','image','message'}）。"""
    if not tax or not tax.exclusive:
        return []
    ok = tax.exclusive_ok(title, html)
    out, seen = [], set()
    for p in image_paths or []:
        cat = tax.category(p)
        if cat in tax.exclusive and cat not in ok and cat not in seen:
            seen.add(cat)
            out.append({
                "code": "EXCLUSIVE_CATEGORY", "category": cat, "image": p,
                "message": u"专属品类图越界：%s 图只允许出现在主题就是它的稿件里"
                           u"（标题点名或正文提两次；本篇没达到；图：%s）" % (cat, p),
            })
    return out


def category_mismatch(title, html, image_paths, tax):
    """官网旧口径：标题只有一个主题品类时，产品品类图必须与它一致。
    只对「品类触发词」里登记过的产品品类判；展会公益/车间实拍等描述性目录不参与，
    否则标题一提「震动」就会把现场记录图误判成品类不符。
    1210：跨品类稿（正文里除标题主题外还有别的品类被讲两次以上）不判——
    「电动类、套类与液体类分别怎么问」这种标题会把「套类」认成唯一主题，配一张电动图就被误判。"""
    if not tax:
        return []
    subj = tax.subject_categories(title)
    if len(subj) != 1:
        return []
    want = next(iter(subj))
    body = tax.body_mentions(html)
    if any(c != want and n >= 2 for c, n in body.items()):
        return []
    out, seen = [], set()
    for p in image_paths or []:
        cat = tax.category(p)
        if cat in tax.triggers and cat != want and cat not in seen:
            seen.add(cat)
            out.append({
                "code": "CATEGORY_MISMATCH", "category": cat, "image": p,
                "message": u"%s：图属「%s」，但标题主题是「%s」——品类不一致" % (p, cat, want),
            })
    return out


def config_problems(tax):
    """可机器判定的配置不变量——都是「改了数据面才会静默失效」的那类。"""
    out = []
    if not tax:
        return [u"配图品类缺失（目录品类为空）——门禁会整体跳过"]
    for c in tax.exclusive:
        if not tax.triggers.get(c):
            out.append(u"专属品类「%s」没有品类触发词：正文怎么提都无法放行，等于永远判红" % c)
    for c, words in tax.triggers.items():
        if not words:
            out.append(u"品类「%s」的触发词为空" % c)
    # 通用款目录若含专属品类，等于给「讲玩具的通用稿」发了安全套图的通行证（12-10 事故根因之一）
    generic = None
    try:
        d = json.load(io.open(os.path.join(os.path.dirname(tax.pool_root), u"配图标签.json"),
                              encoding="utf-8"))
        generic = ((d.get(u"自动选图") or {}).get(u"通用款目录") or None)
    except Exception:
        generic = None
    for c in (generic or []):
        if c in tax.exclusive:
            out.append(u"通用款目录含专属品类「%s」——通用稿会自动配到它，必须移出" % c)
    return out


def violations(title, html, image_paths, tax):
    return category_mismatch(title, html, image_paths, tax) + exclusive_violations(title, html, image_paths, tax)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument(u"--enterprise", required=True, help=u"企业配图目录（含 配图标签.json）")
    ap.add_argument(u"--payload", action="append", default=[], help=u"payload json（可多次）")
    ap.add_argument(u"--check", action="store_true", help=u"只校验配置不变量")
    a = ap.parse_args()
    tax = for_enterprise(a.enterprise)
    bad = config_problems(tax)
    for m in bad:
        print(u"❌ " + m)
    if a.check and not a.payload:
        print(u"配图品类配置：%s" % (u"通过" if not bad else u"%d 处问题" % len(bad)))
        return 1 if bad else 0
    total, n = 0, 0
    for p in a.payload:
        items = json.load(io.open(p, encoding="utf-8"))
        for it in items:
            n += 1
            imgs = [it.get(u"cover")] if it.get(u"cover") else []
            for im in (it.get(u"inline") or []):
                imgs.append(im.get(u"file"))
            hits = violations(it.get(u"title"), it.get(u"html"), imgs, tax)
            total += len(hits)
            for h in hits:
                print(u"❌ %s｜%s" % (it.get(u"title") or it.get(u"id"), h["message"]))
    print(u"配图品类审计：%d 篇，违规 %d 条%s" % (n, total, u"" if not bad else u"，配置问题 %d 处" % len(bad)))
    return 1 if (total or bad) else 0


if __name__ == "__main__":
    sys.exit(main())