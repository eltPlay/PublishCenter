# -*- coding: utf-8 -*-
"""platform_rules.py —— 平台内容硬线单一数据源的 Python 读取口。

正本：publish-pipeline/rules/platform-rules.json
消费方：
  · 本文件的 md2batch_view() 供 scripts/md2batch.py 的创作门使用；
  · Hub Worker 的 platform-rules.ts 读取同一 JSON 的 hub_preflight/redlines(hub) 视图。

为什么要有这一层：规则数据（阈值/正则/提示语）必须只有一处正文。本模块只做
「读 JSON + 过滤 consumers + 还原旧 Python 元组形状」，不复制任何规则值。
JSON 缺失/字段不合法一律抛错（fail-closed），不静默退回空规则。
"""
from __future__ import annotations

import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parents[2]  # scripts -> publish-pipeline -> 工作空间根
RULES_FILE = ROOT / "publish-pipeline" / "rules" / "platform-rules.json"
_CACHE = None


def load(path: str | pathlib.Path | None = None) -> dict:
    """读取并校验规则正本；默认路径固定为仓库内 rules/platform-rules.json。"""
    global _CACHE
    file = pathlib.Path(path) if path else RULES_FILE
    if path is None and _CACHE is not None:
        return _CACHE
    try:
        data = json.loads(file.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise RuntimeError("平台规则正本不存在：%s（先恢复 publish-pipeline/rules/platform-rules.json）" % file)
    except json.JSONDecodeError as exc:
        raise RuntimeError("平台规则正本不是合法 JSON：%s（%s）" % (file, exc))
    if not isinstance(data, dict) or data.get("schema_version") != 1:
        raise RuntimeError("平台规则正本 schema_version 必须为 1：%s" % file)
    if not isinstance(data.get("rule_library"), dict) or not isinstance(data.get("platforms"), dict):
        raise RuntimeError("平台规则正本缺 rule_library/platforms：%s" % file)
    if path is None:
        _CACHE = data
    return data


def _library(data: dict, rule_id: str) -> dict:
    lib = data["rule_library"].get(rule_id)
    if not isinstance(lib, dict) or not isinstance(lib.get("pattern"), str):
        raise RuntimeError("平台规则正本引用了未定义的 rule：%s" % rule_id)
    return lib


def _tuple_rule(data: dict, entry: dict) -> tuple:
    lib = _library(data, str(entry.get("rule")))
    severity = entry.get("severity") or "error"
    note = entry.get("note") or lib.get("note") or ""
    return (severity, lib["pattern"], note)


def md2batch_view(data: dict | None = None) -> dict:
    """还原 md2batch.py 需要的常量形状；只包含 consumers 含 md2batch 的条目。"""
    data = data or load()
    platform_redline = {}
    for key, platform in data["platforms"].items():
        rows = []
        for entry in platform.get("redlines") or []:
            if "md2batch" not in (entry.get("consumers") or []):
                continue
            rows.append(_tuple_rule(data, entry))
        if rows:
            platform_redline[key] = rows

    common = [
        _tuple_rule(data, entry)
        for entry in (data.get("md2batch") or {}).get("common_redlines") or []
    ]

    brand = (data.get("md2batch") or {}).get("toutiao_brand") or {}
    yidian = (data.get("md2batch") or {}).get("yidian") or {}
    social = (data.get("md2batch") or {}).get("social_brand") or {}
    image = (data.get("md2batch") or {}).get("image") or {}
    title_price = (data.get("md2batch") or {}).get("shunqi_title_price") or {}
    title_price_lib = _library(data, str(title_price.get("rule") or "SHUNQI_TITLE_PRICE"))

    return {
        "platform_limits": (data.get("md2batch") or {}).get("limits") or {},
        "platform_redline": platform_redline,
        "common_redline": common,
        "ad_words": list((data.get("md2batch") or {}).get("ad_words") or []),
        "link_keep_platforms": set((data.get("md2batch") or {}).get("link_keep_platforms") or []),
        "shunqi_title_price": (title_price_lib["pattern"], title_price.get("note") or title_price_lib.get("note") or ""),
        "toutiao_brand_max": brand.get("other_max"),
        "toutiao_brand_re": brand.get("other_pattern"),
        "toutiao_own_brand": brand.get("own_by_enterprise") or {},
        "toutiao_title_taboo_pattern": (data.get("md2batch") or {}).get("toutiao_title_taboo_pattern"),
        "enterprise_toutiao_title_taboo": (data.get("md2batch") or {}).get("enterprise_toutiao_title_taboo") or {},
        "zhihu_title_taboo_pattern": (data.get("md2batch") or {}).get("zhihu_title_taboo_pattern"),
        "shunqi_title_morphology": (data.get("md2batch") or {}).get("shunqi_title_morphology") or {},
        "ai_label": (data.get("md2batch") or {}).get("ai_label") or {},
        "yidian_title_special": yidian.get("title_special_pattern"),
        "yidian_promo_max": yidian.get("promo_max"),
        "yidian_aigc_mark": yidian.get("aigc_mark_pattern"),
        "social_brand_platforms": tuple(social.get("platforms") or []),
        "social_brand": social.get("by_enterprise") or {},
        "image": image,
    }