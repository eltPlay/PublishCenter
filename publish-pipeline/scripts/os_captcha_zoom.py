#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
os_captcha_zoom.py —— 把示例企业A官网（example.com / 云速成建站）登录页的图形验证码放大到能看。

为什么需要：验证码原图只有 64×22 px，直接看图基本读不出（0915 实测）。放大 + 去黑边 +
自动对比 + 二值化之后模型才读得准（0916 实测一次读对 `1532`，首轮 IsSuccess:true）。

用法（配合 sites/official-site/publish.js login：它把图写到 临时文件\\official_captcha.jpg）：
    runtime\\python\\python.exe publish-pipeline\\scripts\\os_captcha_zoom.py
        → 读 临时文件\\official_captcha.jpg，写 临时文件\\official_captcha_big2.png（默认放大 16×）
    ... os_captcha_zoom.py --scale 10 --threshold 140 --src <图> --dst <图>

参数说明：--scale 放大倍数（10~16 实测都好读）；--threshold 二值化阈值（120~160 之间够用）；
         --crop 边框裁剪像素（默认 8,3,8,3 = 左/上/右/下），黑边框留着会干扰识别。
"""
import argparse
import os
import sys

WS = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # → 工作空间根


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=os.path.join(WS, "临时文件", "official_captcha.jpg"))
    ap.add_argument("--dst", default=os.path.join(WS, "临时文件", "official_captcha_big2.png"))
    ap.add_argument("--scale", type=int, default=16)
    ap.add_argument("--threshold", type=int, default=150)
    ap.add_argument("--crop", default="8,3,8,3", help="左,上,右,下 各裁多少像素")
    a = ap.parse_args()

    try:
        from PIL import Image, ImageOps
    except ImportError:
        print("缺 Pillow：用 runtime\\python\\python.exe -m pip install pillow 或 --no-index --find-links runtime\\wheels pillow")
        return 2
    if not os.path.exists(a.src):
        print("源图不存在：%s（先跑 publish.js login，它会把验证码写到这里）" % a.src)
        return 2

    l, t, r, b = (int(x) for x in a.crop.split(","))
    im = Image.open(a.src).convert("L")
    w, h = im.size
    inner = im.crop((l, t, w - r, h - b)) if (w - l - r) > 4 and (h - t - b) > 4 else im
    inner = ImageOps.autocontrast(inner)
    inner = inner.resize((inner.width * a.scale, inner.height * a.scale), Image.LANCZOS)
    inner = inner.point(lambda p: 0 if p < a.threshold else 255)
    os.makedirs(os.path.dirname(a.dst), exist_ok=True)
    inner.save(a.dst)
    print("放大图已写出：%s（%d×%d，原图 %d×%d，scale=%d threshold=%d）" % (a.dst, inner.width, inner.height, w, h, a.scale, a.threshold))
    print("→ 用 Read 工具看这张图，把「最可能的 + 易混的」当候选写进 临时文件\\official_captcha_code.txt（空格分隔；读不出写 RETRY）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
