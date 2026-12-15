# -*- coding: utf-8 -*-
"""gen_topic_images.py —— 按选题计划的「待生图清单」生成专属配图（1028）。

定位：配图库是资产，围绕主题写稿必然重合，**复用优先**；只有 plan_images.js 判定
「相关图不足 2 张」时才生成。生成结果入库、打标签，下次同主题直接复用。

输入：产物库/文档/示例企业D-选题计划-<日期>-待生图.json（plan_images.js --apply 产出）
输出：企业配图/示例企业D/示例企业D配图<N>-专属-<slug>.jpg + 配图标签.json 新增条目
依赖：本机 OpenCode skill 的 image.py（它自己读 skill 目录的 .env，本脚本不碰 key 明文）；
      客户机不跑本脚本——它没有 key，也不该有。

用法：
  runtime\\python\\python.exe publish-pipeline\\scripts\\gen_topic_images.py --date 20261030 --dry-run
  ... --date 20261030 --apply
  ... --date 20261030 --apply --model wan2.7-image --max 4
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from wsroot import WS_ROOT as ROOT

DOC = ROOT / "产物库" / "文档"
IMG_DIR = ROOT / "企业配图" / "示例企业D"
LABEL = IMG_DIR / "配图标签.json"
SKILL_DIR = Path(os.environ.get("USERPROFILE", r"C:/Users/user")) / ".config" / "opencode" / "skills" / "qianwen-image-generation"
IMAGE_PY = SKILL_DIR / "scripts" / "image.py"

# 按主题拼 prompt：只描述空间与工艺氛围，不写具体项目；正文不得写成实景
PROMPT_MAIN = {
    "净化车间": "{industry}{space}内部，彩钢板墙面，环氧地坪，送风机组与管线，工业摄影，明亮，无人物，无文字",
    "工厂展厅": "{industry}{space}内部，展陈与灯光，开阔空间，室内建筑摄影，无人物，无文字",
}
PROMPT_VERTICAL = "{space}{angle}空间，现代装修，材质与灯光，室内摄影，无人物，无文字"
PROMPT_GENERIC = "{space}场景，现代商业空间，室内摄影，无人物，无文字"


def slugify(text: str) -> str:
    s = re.sub(r"示例企业D|示例企业D|建设", "", text or "")
    s = re.sub(r"[^\u4e00-\u9fa5A-Za-z0-9]+", "", s)
    return s[:20] or "专题"


def next_no() -> int:
    mx = 0
    for f in IMG_DIR.glob("示例企业D配图*"):
        m = re.search(r"配图(\d+)", f.name)
        if m:
            mx = max(mx, int(m.group(1)))
    return mx + 1


def build_prompt(item: dict) -> str:
    line = item.get("line")
    if line == "main":
        tpl = PROMPT_MAIN.get(item.get("spaceKey") or "", PROMPT_MAIN["净化车间"])
        # space 字段可能已被映射（电子洁净车间），industry 单列
        sp = item.get("space") or ""
        ind = item.get("industry") or ""
        if ind and not sp.startswith(ind):
            sp = ind + sp
        return tpl.format(industry=ind, space=sp, angle=item.get("angle") or "")
    if line == "vertical":
        return PROMPT_VERTICAL.format(space=item.get("space") or "", angle=item.get("angle") or "")
    return PROMPT_GENERIC.format(space=item.get("space") or "")


def generate(prompt: str, out_png: Path, model: str) -> None:
    req = {
        "prompt": prompt,
        "negative_prompt": "人物,人脸,文字,字母,水印,logo,二维码,杂乱",
        "size": "1280*960",
    }
    cmd = [
        sys.executable, str(IMAGE_PY),
        "--model", model,
        "--request", json.dumps(req, ensure_ascii=True),
        "--output", str(out_png),
    ]
    r = subprocess.run(cmd, cwd=str(SKILL_DIR), capture_output=True, text=True, timeout=300)
    if r.returncode != 0 or not out_png.exists() or out_png.stat().st_size < 10000:
        raise RuntimeError("生图失败: " + ((r.stderr or r.stdout or "")[-300:]))


def to_jpeg(src: Path, dst: Path) -> None:
    from PIL import Image
    im = Image.open(src).convert("RGB")
    im.save(dst, "JPEG", quality=88, optimize=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", required=True)
    ap.add_argument("--model", default="wan2.7-image")
    ap.add_argument("--max", type=int, default=6, help="单次最多生成几张（防误跑烧额度）")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    need_path = DOC / f"示例企业D-选题计划-{args.date}-待生图.json"
    if not need_path.exists():
        print(f"✖ 待生图清单不存在：{need_path.name}（先跑 plan_images.js --apply）")
        return 2
    need = json.loads(need_path.read_text(encoding="utf-8"))
    if not need:
        print("✅ 没有缺口，不用生成")
        return 0

    jobs = []
    for it in need:
        n = int(it.get("need") or 1)
        for k in range(n):
            jobs.append({**it, "seq": k + 1})
    if len(jobs) > args.max:
        print(f"⚠ 缺口 {len(jobs)} 张，超过 --max {args.max}，只做前 {args.max} 张")
        jobs = jobs[: args.max]

    labels = json.loads(LABEL.read_text(encoding="utf-8"))
    no = next_no()
    made = []
    for it in jobs:
        prompt = build_prompt(it)
        slug = slugify(it.get("title") or it.get("space") or "")
        name = f"示例企业D配图{no}-专属-{slug}" + (f"-{it['seq']}" if it.get("seq", 1) > 1 else "") + ".jpg"
        dst = IMG_DIR / name
        print(f"\n[{no}] {it.get('title')}\n  prompt: {prompt}\n  -> {name}")
        if args.dry_run:
            no += 1
            continue
        with tempfile.TemporaryDirectory() as td:
            png = Path(td) / "out.png"
            generate(prompt, png, args.model)
            to_jpeg(png, dst)
        tags = [t for t in {it.get("space"), it.get("angle"), it.get("industry"), "专属"} if t]
        labels["images"][name] = {
            "tags": list(dict.fromkeys(tags)),
            "brand_visible": False,
            "banned": False,
            "note": f"AI 生成（{args.model}，{args.date} 按选题缺口生成）· 示意性质，正文不得写成实景拍摄",
        }
        made.append({"name": name, "title": it.get("title"), "tags": labels["images"][name]["tags"]})
        no += 1

    if args.apply and made:
        LABEL.write_text(json.dumps(labels, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"\n✅ 生成 {len(made)} 张，标签表 {len(labels['images'])} 条")
        print("下一步：重跑 plan_images.js --apply 回填计划")
    return 0


if __name__ == "__main__":
    sys.exit(main())
