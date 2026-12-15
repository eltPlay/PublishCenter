# -*- coding: utf-8 -*-
"""配图审核/媒体目标策略/视觉指纹的 Python 镜像（与 lib/image-policy.js 同数据、同语义）。

只读正本：publish-pipeline/rules/image-policy.json、迁移基线、企业配图/<企业>/配图审核.json。
企业未启用策略时保持旧行为；启用后，基线外新图默认 pending，自动选图不得使用。
"""
import hashlib
import io
import json
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RULES = ROOT / "publish-pipeline" / "rules"
CONFIG_FILE = RULES / "image-policy.json"
BASELINE_FILE = RULES / "image-review-baseline.json"
IMG_ROOT = ROOT / "企业配图"
REVIEW_FILE = "配图审核.json"
VISUAL_FILE = "配图视觉索引.json"
STRATEGY_FILE = "配图策略.json"
_CACHE = {}


def read_json(file, fallback):
    p = Path(file)
    try:
        st = p.stat()
        key = str(p.resolve())
        stamp = (st.st_mtime_ns, st.st_size)
        if key in _CACHE and _CACHE[key][0] == stamp:
            return _CACHE[key][1]
        value = json.loads(p.read_text(encoding="utf-8"))
        _CACHE[key] = (stamp, value)
        return value
    except Exception:
        return fallback


def clear_cache():
    _CACHE.clear()


def norm(v):
    return str(v or "").strip()


def norm_list(v):
    if isinstance(v, (list, tuple, set)):
        return [norm(x) for x in v if norm(x)]
    if isinstance(v, str):
        return [x.strip() for x in v.split(",") if x.strip()]
    return []


def base_name(v):
    return norm(v).replace("\\", "/").rsplit("/", 1)[-1]


def image_dir(enterprise):
    ent = norm(enterprise)
    aliases = read_json(ROOT / "publish-pipeline" / "auth-manager" / "enterprise-aliases.json", {})
    rec = (aliases.get("accounts") or {}).get(ent) or {}
    ent = rec.get("imageLibOf") or ent
    return IMG_ROOT / ent if ent else IMG_ROOT


def canonical(enterprise):
    return image_dir(enterprise).name


def load_config():
    j = read_json(CONFIG_FILE, None)
    if not j:
        j = {}
    return {"_error": "" if j else "配图策略缺失或 JSON 损坏：%s" % CONFIG_FILE,
            "version": int(j.get("version") or 1), "review": j.get("review") or {},
            "similarity": j.get("similarity") or {}, "enterprises": j.get("enterprises") or {}}


def load_baseline():
    return read_json(BASELINE_FILE, {}).get("enterprises") or {}


def baseline_error():
    return "" if BASELINE_FILE.exists() else "历史迁移基线缺失：%s" % BASELINE_FILE


def load_local(enterprise, filename):
    return read_json(image_dir(enterprise) / filename, {})


def load_review(enterprise):
    file = image_dir(enterprise) / REVIEW_FILE
    j = load_local(enterprise, REVIEW_FILE)
    if file.exists() and not isinstance(j.get("images"), dict):
        return {"version": 1, "images": {}, "_error": "审核文件 JSON 损坏或缺 images：%s" % file}
    return j if isinstance(j.get("images"), dict) else {"version": 1, "images": {}}


def load_visual(enterprise):
    file = image_dir(enterprise) / VISUAL_FILE
    j = load_local(enterprise, VISUAL_FILE)
    if file.exists() and not isinstance(j.get("images"), dict):
        return {"version": 1, "images": {}, "_error": "视觉索引 JSON 损坏或缺 images：%s" % file}
    return j if isinstance(j.get("images"), dict) else {"version": 1, "images": {}}


def load_strategy(enterprise):
    return load_local(enterprise, STRATEGY_FILE) or {}


def context_of(opts=None):
    o = opts or {}
    platform = norm(o.get("platform"))
    media = norm(o.get("media") or o.get("mediaName") or o.get("targetMedia"))
    target = norm(o.get("target")) or ("geo_media" if media or platform.lower() in ("geo", "geo_media") else platform)
    return {"platform": platform, "media": media, "target": target,
            "articleType": norm(o.get("articleType") or o.get("article_type") or o.get("topic")),
            "slot": norm(o.get("slot")) or "body"}


def enterprise_policy(enterprise):
    cfg = load_config()
    base = cfg["enterprises"].get(enterprise) or cfg["enterprises"].get(canonical(enterprise))
    local = load_strategy(enterprise)
    if not base and not local and not cfg.get("_error"):
        return None
    out = dict(cfg)
    out.update(base or {})
    out.update(local)
    out["review"] = cfg["review"]
    out["similarity"] = dict(cfg["similarity"], **(local.get("similarity") or {}))
    return out


def target_policy(policy, target):
    return ((policy or {}).get("targets") or {}).get(target) or {}


def merge_rule(a, b):
    out = dict(a or {})
    for k, v in (b or {}).items():
        if isinstance(v, list) or isinstance(out.get(k), list):
            vals = norm_list(out.get(k)) + norm_list(v)
            out[k] = list(dict.fromkeys(x for x in vals if x))
        elif isinstance(v, bool):
            out[k] = bool(out.get(k) or v)
        elif isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = dict(out[k], **v)
        else:
            out[k] = v
    return out


def rule_for(enterprise, opts=None):
    p = enterprise_policy(enterprise)
    if not p:
        return {}
    ctx = context_of(opts)
    rule = target_policy(p, ctx["target"]).get("rule") or {}
    rule = merge_rule(rule, (p.get("platformRules") or {}).get(ctx["platform"]))
    rule = merge_rule(rule, (p.get("mediaRules") or {}).get(ctx["media"]))
    return rule


def match_one(value, ctx, kind):
    v = norm(value)
    if not v or v == "*":
        return True
    if kind == "media":
        return v.casefold() == ctx["media"].casefold()
    if kind == "articleTypes":
        return v == ctx["articleType"]
    if kind == "slots":
        return v == ctx["slot"] or (v == "body" and ctx["slot"].startswith("body"))
    return v in (ctx["platform"], ctx["target"])


def match_list(values, ctx, kind):
    vals = norm_list(values)
    return not vals or any(match_one(v, ctx, kind) for v in vals)


def scope_verdict(rec, ctx):
    r = rec or {}
    for key, kind in (("blocked_platforms", "platforms"), ("blocked_media", "media"),
                      ("blocked_article_types", "articleTypes"), ("blocked_slots", "slots")):
        if norm_list(r.get(key)) and match_list(r.get(key), ctx, kind):
            return {"ok": False, "code": "TARGET_BLOCKED", "reason": key + " 命中当前目标"}
    for key, kind in (("platforms", "platforms"), ("media", "media"),
                      ("article_types", "articleTypes"), ("slots", "slots")):
        if not match_list(r.get(key), ctx, kind):
            return {"ok": False, "code": "OUT_OF_SCOPE", "reason": "审核范围 %s 不含当前目标" % key}
    return {"ok": True, "code": "", "reason": ""}


def hidden_verdict(table, name):
    media = (table or {}).get("媒体稿配图") or {}
    if base_name(name) in norm_list(media.get("禁用")):
        return {"status": "blocked", "source": "媒体稿配图.禁用"}
    if base_name(name) in norm_list(media.get("隐晦可用")):
        return {"status": "approved", "source": "媒体稿配图.隐晦可用"}
    return None


def baseline_names(enterprise):
    all_ = load_baseline()
    return list(dict.fromkeys(norm_list(all_.get(enterprise)) + norm_list(all_.get(canonical(enterprise)))))


def review_for(enterprise, name, rec=None, opts=None, table=None):
    base = base_name(name)
    original = rec or {}
    review_doc = load_review(enterprise)
    local = review_doc["images"].get(base) or {}
    merged = dict(original, **local)
    policy = enterprise_policy(enterprise)
    ctx = context_of(opts)
    target_cfg = target_policy(policy, ctx["target"])
    hidden = hidden_verdict(table, base)
    if original.get("banned") or original.get("review_status") == "blocked" or local.get("status") == "blocked":
        status, source = "blocked", REVIEW_FILE if local.get("status") == "blocked" else "配图标签.json"
    elif review_doc.get("_error"):
        status, source = "needs_review", review_doc["_error"]
    elif local.get("status") == "needs_review" or original.get("review_status") == "needs_review":
        status, source = "needs_review", REVIEW_FILE if local.get("status") else "配图标签.json"
    elif ctx["target"] == "geo_media" and hidden and hidden["status"] == "blocked":
        status, source = "blocked", hidden["source"]
    elif local.get("status"):
        status, source = local["status"], REVIEW_FILE
    elif original.get("review_status"):
        status, source = original["review_status"], "配图标签.json"
    elif ctx["target"] == "geo_media" and hidden:
        status, source = hidden["status"], hidden["source"]
    elif policy and policy.get("_error"):
        status, source = "needs_review", policy["_error"]
    elif target_cfg.get("legacyMode") == "hidden_list":
        status, source = "pending", "未做媒体隐晦审核"
    elif not policy:
        status, source = "legacy_approved", "未启用审核策略的兼容企业"
    elif policy.get("baseline") and baseline_error():
        status, source = "needs_review", baseline_error()
    elif base in baseline_names(enterprise):
        status, source = (policy.get("review") or {}).get("legacyStatus", "legacy_approved"), "image-review-baseline.json"
    else:
        status, source = (policy.get("review") or {}).get("defaultStatus", "pending"), "不在历史迁移基线"
    scope = scope_verdict(merged, ctx)
    rule = rule_for(enterprise, ctx)
    global_review = (policy or {}).get("review") or load_config()["review"]
    auto_statuses = norm_list(rule.get("autoPickStatuses")) or norm_list(global_review.get("autoPickStatuses")) or ["approved", "legacy_approved"]
    visual_error = visual_for(enterprise, base, merged).get("error") or ""
    return {"name": base, "status": status, "source": source,
            "auto": status in auto_statuses and scope["ok"] and not visual_error,
            "scope": scope, "record": merged, "local": local, "visualError": visual_error,
            "reviewer": norm(merged.get("reviewer")),
            "reviewedAt": norm(merged.get("reviewed_at") or merged.get("reviewedAt")), "note": norm(merged.get("note")),
            "context": ctx, "rule": rule}


def manual_issue(review):
    r = review or {}
    cfg = load_config()["review"]
    if r.get("visualError"):
        return {"severity": "error", "code": "IMAGE_BROKEN",
                "msg": "%s：图片无法解码，先修复原图（%s）" % (r.get("name"), r.get("visualError"))}
    if r.get("status") in ("blocked", "needs_review") or (r.get("scope") or {}).get("code") == "TARGET_BLOCKED":
        return {"severity": "error", "code": "IMAGE_NEEDS_REVIEW" if r.get("status") == "needs_review" else "IMAGE_REVIEW_BLOCKED",
                "msg": "%s：%s（%s），当前目标不可使用" % (r.get("name"), r.get("status"), r.get("source"))}
    if not r.get("auto"):
        mode = (r.get("rule") or {}).get("manualPending") or cfg.get("manualPending") or "warn"
        scope = r.get("scope") or {}
        return {"severity": "error" if mode == "error" else "warn",
                "code": "IMAGE_OUT_OF_SCOPE" if not scope.get("ok") else "IMAGE_REVIEW_PENDING",
                "msg": "%s：%s（%s）；%s，人工使用须复核" % (r.get("name"), r.get("status"), r.get("source"),
                                                         scope.get("reason") or "未获当前目标自动选图资格")}
    return None


def visual_for(enterprise, name, rec=None):
    base = base_name(name)
    visual_doc = load_visual(enterprise)
    local = visual_doc["images"].get(base) or {}
    out = dict((rec or {}).get("visual") or {})
    out.update(local)
    out["dhash"] = norm(local.get("dhash") or (rec or {}).get("dhash"))
    out["sha256"] = norm(local.get("sha256") or (rec or {}).get("sha256"))
    out["error"] = visual_doc.get("_error") or next((norm(x.get("error")) for x in (visual_doc.get("errors") or [])
                         if base_name(x.get("image")) == base), "")
    return out


def hamming(a, b):
    x, y = norm(a).lower(), norm(b).lower()
    if not x or len(x) != len(y) or any(c not in "0123456789abcdef" for c in x + y):
        return None
    return sum((int(c, 16) ^ int(d, 16)).bit_count() for c, d in zip(x, y))


def similar_pairs(names, enterprise, max_distance=None):
    limit = int(max_distance if max_distance is not None else load_config()["similarity"].get("maxDistance", 9))
    rows = [base_name(x) for x in norm_list(names)]
    out = []
    for i, a_name in enumerate(rows):
        for b_name in rows[i + 1:]:
            a, b = visual_for(enterprise, a_name), visual_for(enterprise, b_name)
            if a.get("sha256") and a.get("sha256") == b.get("sha256"):
                out.append({"a": a_name, "b": b_name, "distance": 0, "exact": True})
                continue
            d = hamming(a.get("dhash"), b.get("dhash"))
            if d is not None and d <= limit:
                out.append({"a": a_name, "b": b_name, "distance": d, "exact": False})
    return out


def visual_cluster_map(names, enterprise):
    rows = list(dict.fromkeys(base_name(x) for x in norm_list(names)))
    parent = {n: n for n in rows}

    def find(n):
        while parent[n] != n:
            parent[n] = parent[parent[n]]
            n = parent[n]
        return n

    for pair in similar_pairs(rows, enterprise):
        a, b = find(pair["a"]), find(pair["b"])
        if a != b:
            parent[b] = a
    return {n: find(n) for n in rows}


def fingerprint(enterprise):
    payload = json.dumps({"cfg": read_json(CONFIG_FILE, {}), "baseline": read_json(BASELINE_FILE, {}),
                          "review": load_review(enterprise), "strategy": load_strategy(enterprise),
                          "visual": load_visual(enterprise)}, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]
