# -*- coding: utf-8 -*-
"""逐图审核与视觉指纹索引。
用法：
  python image_review.py --enterprise 示例企业F --image oy-new.jpg --status approved \
    --reviewer "王秋丽" --platform geo_media --media 热闻资讯 --note "贝壳静物，无包装正面" --apply
  python image_review.py --enterprise 示例企业D --refresh-visual --apply

默认 dry-run；--apply 才写 企业配图/<企业>/配图审核.json / 配图视觉索引.json。
approved 必须给真实审核人；pending/needs_review/blocked 可用于机器退回。
"""
import argparse
import hashlib
import io
import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import image_policy as ip

EXTS = (".jpg", ".jpeg", ".png", ".webp")


def atomic_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    ip.clear_cache()


def find_images(enterprise, names):
    root = ip.image_dir(enterprise)
    wanted = {ip.base_name(x) for x in names}
    found = {}
    for fp in root.rglob("*"):
        if fp.is_file() and fp.suffix.lower() in EXTS and fp.name in wanted and fp.name not in found:
            found[fp.name] = fp
    missing = sorted(wanted - set(found))
    if missing:
        raise ValueError("图片文件不存在：" + "、".join(missing))
    return found


def registered_names(enterprise):
    tags = ip.read_json(ip.image_dir(enterprise) / "配图标签.json", {})
    names = set((tags.get("images") or {}).keys())
    for files in ((tags.get("自动选图") or {}).get("目录序列") or {}).values():
        names.update(ip.base_name(x) for x in files)
    names.update((ip.load_review(enterprise).get("images") or {}).keys())
    return sorted(names)


def fingerprint(fp):
    sha = hashlib.sha256()
    with open(fp, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            sha.update(chunk)
    from PIL import Image, ImageOps
    with Image.open(fp) as im:
        im = ImageOps.exif_transpose(im).convert("L")
        width, height = im.size
        small = im.resize((17, 16))
        px = list(small.get_flattened_data()) if hasattr(small, "get_flattened_data") else list(small.getdata())
    bits = 0
    count = 0
    for y in range(16):
        for x in range(16):
            bits = (bits << 1) | int(px[y * 17 + x] < px[y * 17 + x + 1])
            count += 1
    return {"sha256": sha.hexdigest(), "dhash": ("%0*x" % (count // 4, bits)),
            "width": width, "height": height}


def refresh_visual(enterprise, names=None, apply=False):
    names = sorted(set(names or registered_names(enterprise)))
    files = find_images(enterprise, names)
    doc = ip.load_visual(enterprise)
    if doc.get("_error"):
        raise ValueError(doc["_error"] + "；拒绝覆盖旧索引")
    doc["version"] = 1
    doc["images"] = dict(doc.get("images") or {})
    changes = []
    errors = []
    for name in names:
        fp = files[name]
        try:
            new = fingerprint(fp)
        except Exception as exc:
            errors.append({"image": name, "error": "%s: %s" % (fp, exc)})
            continue
        old = (doc["images"].get(name) or {})
        current = dict(old, **new)
        current["relativePath"] = str(fp.relative_to(ip.image_dir(enterprise))).replace("\\", "/")
        current["indexedAt"] = datetime.now(timezone.utc).isoformat()
        if old != current:
            changes.append(name)
        doc["images"][name] = current
    doc["errors"] = errors
    if apply:
        atomic_json(ip.image_dir(enterprise) / ip.VISUAL_FILE, doc)
    return changes, doc, errors


def review(enterprise, names, status, args, apply=False):
    if status == "approved" and not args.reviewer:
        raise ValueError("--status approved 必须显式给 --reviewer <真实审核人>，不能由脚本冒充人工审核")
    files = find_images(enterprise, names)
    doc = ip.load_review(enterprise)
    if doc.get("_error"):
        raise ValueError(doc["_error"] + "；拒绝覆盖旧审核记录")
    doc["version"] = 1
    doc["images"] = dict(doc.get("images") or {})
    now = datetime.now(timezone.utc).isoformat()
    for name in names:
        base = ip.base_name(name)
        old = dict(doc["images"].get(base) or {})
        rec = dict(old)
        rec.update({"status": status, "reviewer": args.reviewer or "machine:image-gate", "reviewed_at": now,
                    "note": args.note or old.get("note") or ""})
        if args.clear_scope:
            for key in ("platforms", "media", "article_types", "slots"):
                rec.pop(key, None)
        for key, value in (("platforms", args.platform), ("media", args.media),
                           ("article_types", args.article_type), ("slots", args.slot)):
            if value:
                rec[key] = ip.norm_list(value)
        rec["sha256"] = fingerprint(files[base])["sha256"]
        doc["images"][base] = rec
    if apply:
        atomic_json(ip.image_dir(enterprise) / ip.REVIEW_FILE, doc)
        refresh_visual(enterprise, [ip.base_name(x) for x in names], apply=True)
    return doc


def selftest():
    tmp = Path(tempfile.mkdtemp(prefix="image-review-selftest-"))
    old_root = ip.IMG_ROOT
    try:
        ip.IMG_ROOT = tmp
        ent = "夹具企业"
        root = ip.image_dir(ent)
        root.mkdir(parents=True)
        from PIL import Image
        a = Image.new("RGB", (64, 64), "white")
        for x in range(32):
            for y in range(64):
                a.putpixel((x, y), (0, 0, 0))
        a.save(root / "a.png")
        a.save(root / "a-copy.png")
        b = Image.new("RGB", (64, 64), "white")
        for y in range(0, 64, 4):
            for yy in range(y, min(64, y + 2)):
                for x in range(64):
                    b.putpixel((x, yy), (0, 0, 0))
        b.save(root / "b.png")
        changes, _, errors = refresh_visual(ent, ["a.png", "a-copy.png", "b.png"], apply=True)
        assert not errors
        assert len(changes) == 3
        pairs = ip.similar_pairs(["a.png", "a-copy.png", "b.png"], ent)
        assert any(x["a"] == "a.png" and x["b"] == "a-copy.png" for x in pairs), pairs
        assert ip.hamming(ip.visual_for(ent, "a.png")["dhash"], ip.visual_for(ent, "b.png")["dhash"]) > 9
        args = argparse.Namespace(reviewer="测试审核人", note="夹具", clear_scope=False,
                                  platform="geo_media", media="媒体A", article_type="", slot="")
        review(ent, ["a.png"], "approved", args, apply=True)
        r = ip.review_for(ent, "a.png", {}, {"platform": "geo_media", "media": "媒体A"}, {})
        assert r["auto"], r
        r2 = ip.review_for(ent, "a.png", {}, {"platform": "geo_media", "media": "媒体B"}, {})
        assert not r2["auto"] and r2["scope"]["code"] == "OUT_OF_SCOPE", r2
        print("PASS 审核范围/写盘回读/同图指纹/不同图指纹/媒体A不继承到媒体B")
        return 0
    finally:
        ip.IMG_ROOT = old_root
        ip.clear_cache()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--enterprise")
    ap.add_argument("--image", action="append", default=[])
    ap.add_argument("--status", choices=["pending", "approved", "needs_review", "blocked"])
    ap.add_argument("--reviewer", default="")
    ap.add_argument("--note", default="")
    ap.add_argument("--platform", default="")
    ap.add_argument("--media", default="")
    ap.add_argument("--article-type", default="")
    ap.add_argument("--slot", default="")
    ap.add_argument("--clear-scope", action="store_true")
    ap.add_argument("--refresh-visual", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    if a.selftest:
        return selftest()
    if not a.enterprise:
        ap.error("缺 --enterprise")
    if a.refresh_visual:
        changed, _, errors = refresh_visual(a.enterprise, a.image, apply=a.apply)
        print(("OK" if a.apply else "DRY") + " 视觉索引变更 %d 张；%s" % (len(changed), ip.image_dir(a.enterprise) / ip.VISUAL_FILE))
        for err in errors:
            print("ERROR 图片无法解码：%s｜%s" % (err["image"], err["error"]))
        return 1 if errors else 0
    if not a.image or not a.status:
        ap.error("审核需 --image <文件>（可重复）与 --status；或只用 --refresh-visual")
    doc = review(a.enterprise, a.image, a.status, a, apply=a.apply)
    print(("OK" if a.apply else "DRY") + " 审核写盘 %d 张 -> %s" % (len(a.image), ip.image_dir(a.enterprise) / ip.REVIEW_FILE))
    for name in a.image:
        print(json.dumps(doc["images"][ip.base_name(name)], ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
