# -*- coding: utf-8 -*-
r"""生成一次性的配图审核迁移基线。只收当前已登记的自动候选，不扫未登记素材。
用法：runtime\python\python.exe publish-pipeline\scripts\build_image_review_baseline.py --apply
⚠ 这是迁移动作，不是日常“全部批准”按钮；日常审核用 image_review.py。
"""
import argparse
import json
import os
import tempfile
from datetime import datetime, timezone

import image_policy as ip


def collect():
    cfg = ip.load_config()
    out = {}
    for ent, rule in cfg["enterprises"].items():
        if not rule.get("baseline") or not (ip.IMG_ROOT / ent).is_dir():
            continue
        tags = ip.read_json(ip.image_dir(ent) / "配图标签.json", {})
        names = set((tags.get("images") or {}).keys())
        seqs = ((tags.get("自动选图") or {}).get("目录序列") or {})
        for files in seqs.values():
            names.update(ip.base_name(x) for x in files)
        out[ent] = sorted(x for x in names if x)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()
    ents = collect()
    doc = {
        "version": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "note": "1124 配图审核上线时的历史候选迁移基线。仅保证旧机制兼容，不代表适合所有平台；新图不得追加进本文件取得资格，须写企业配图/<企业>/配图审核.json。",
        "enterprises": ents,
    }
    text = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
    if not a.apply:
        print(text)
        return 0
    ip.BASELINE_FILE.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix="image-baseline-", suffix=".json", dir=str(ip.BASELINE_FILE.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
        os.replace(tmp, ip.BASELINE_FILE)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    ip.clear_cache()
    print("OK %s（企业 %d 家；仅迁移当前登记候选）" % (ip.BASELINE_FILE, len(ents)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
