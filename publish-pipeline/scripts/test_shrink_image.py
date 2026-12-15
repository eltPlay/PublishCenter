# test_shrink_image.py —— 配图压缩器（scripts/shrink_image.py 正本）的回归测试
#
# 为什么必须有（0920）：压缩规则此前有**两套**——9876 人工补发走本脚本（EXIF 摆正 + 长边 1920 + q88），
# CLI 发布链路走 lib/helpers.js 里一份**内联 Python**（只按体积降档，既不摆 EXIF 也没有长边上限）。
# 同一张 4000×3000 的图，页面传出来 1920、CLI 发出去还是 4000 px 宽，两边都自称"自动压缩"。
# 现在统一到 shrink_image.py 一处（helpers.js 改为调本文件 + --max-bytes）。
# 下面每条断言钉住一个"合并后不许丢"的行为；哪天有人再抄第二套，这里会红。
#
# 用法：runtime\python\python.exe publish-pipeline\scripts\test_shrink_image.py
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
WS = os.path.dirname(os.path.dirname(HERE))
SHRINK = os.path.join(HERE, "shrink_image.py")
PY = sys.executable

try:
    from PIL import Image
except Exception as e:
    print("❌ 缺 Pillow，无法自测（用 runtime\\python\\python.exe 跑）：" + str(e))
    sys.exit(1)

passed = failed = 0


def check(name, cond, detail=""):
    global passed, failed
    detail = "" if detail is None else (detail if isinstance(detail, str) else repr(detail))
    if cond:
        passed += 1
        print("  [OK]   %s%s" % (name, (" —— " + detail) if detail else ""))
    else:
        failed += 1
        print("  [FAIL] %s%s" % (name, (" —— " + detail) if detail else ""))


def run(src, outdir, extra=None):
    args = [PY, SHRINK, src, outdir] + (extra or [])
    p = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    last = (p.stdout or "").strip().splitlines()
    return p.returncode, (last[-1] if last else ""), (p.stderr or "")


def big_image(path, w, h, alpha=False):
    """密噪图（os.urandom）。⚠ 别改成"每隔几像素填一个"的稀疏图——那种图 9/10 是同一个颜色，
    PNG 反到比缩放后小，测不出体积兜底（0920 写这版时就先踩了一次：合成图不真实，断言全歪）。
    JPEG 一律 q95 存，保证原图够大，任何降档都能测出"变小"。"""
    mode = "RGBA" if alpha else "RGB"
    img = Image.frombytes(mode, (w, h), os.urandom(w * h * (4 if alpha else 3)))
    if alpha:
        img.save(path)
    else:
        img.save(path, "JPEG", quality=95)
    return path


def main():
    tmp = tempfile.mkdtemp(prefix="shrink_test_")
    src = os.path.join(tmp, "big.jpg")
    big_image(src, 2400, 1600)
    src_png = os.path.join(tmp, "alpha.png")
    big_image(src_png, 2200, 1400, alpha=True)
    small = os.path.join(tmp, "small.png")
    big_image(small, 200, 100)

    print("== A. 不给体积上限（9876 人工补发那条路）：长边必须收到 1920 ==")
    d = os.path.join(tmp, "a"); os.makedirs(d)
    rc, dst, err = run(src, d)
    ok = rc == 0 and dst and os.path.isfile(dst)
    check("退出码 0 且产出文件存在", ok, "rc=%d dst=%s" % (rc, os.path.basename(dst)))
    if ok:
        with Image.open(dst) as im:
            check("长边 == 1920（AGENTS.md 与人补发卡的口径）", max(im.size) == 1920, "%dx%d" % im.size)
        check("体积比原图小", os.path.getsize(dst) < os.path.getsize(src),
              "%.0fKB → %.0fKB" % (os.path.getsize(src) / 1024, os.path.getsize(dst) / 1024))

    print("== B. 给体积上限（CLI 链路：CSDN/一点号 4.5MB、B站 2MB）==")
    d = os.path.join(tmp, "b"); os.makedirs(d)
    rc, dst, err = run(src, d, ["--max-bytes", "400000"])
    ok = rc == 0 and dst and os.path.isfile(dst)
    check("退出码 0 且产出文件存在", ok, "rc=%d" % rc)
    if ok:
        check("产物 ≤ 上限", os.path.getsize(dst) <= 400000, "%dB" % os.path.getsize(dst))
        with Image.open(dst) as im:
            check("体积兜底之后长边仍 ≤1920（老内联版做不到这条）", max(im.size) <= 1920, "%dx%d" % im.size)
        check("stderr 里留了降档痕迹", "体积兜底" in err,
              err.strip().splitlines()[-1][:90] if err.strip() else "")

    print("== C. 透明通道：保持 PNG、不许糊成 JPEG ==")
    d = os.path.join(tmp, "c"); os.makedirs(d)
    rc, dst, err = run(src_png, d, ["--max-bytes", "3000000"])
    ok = rc == 0 and dst and os.path.isfile(dst)
    check("产出仍是 .png", ok and dst.lower().endswith(".png"), os.path.basename(dst) if dst else "rc=%d" % rc)
    if ok:
        with Image.open(dst) as im:
            check("透明通道仍在（mode 含 A）", "A" in im.mode, im.mode)
        check("≤ 上限（PNG 无质量档，靠降尺寸达标）", os.path.getsize(dst) <= 3000000, "%dB" % os.path.getsize(dst))

    print("== D. 压到底仍不达标：不许假装成功，要明说 ==")
    d = os.path.join(tmp, "d"); os.makedirs(d)
    rc, dst, err = run(small, d, ["--max-bytes", "500"])
    check("仍然产出文件（给最接近能用的最小档，而不是原地放弃）", rc == 0 and bool(dst) and os.path.isfile(dst),
          os.path.basename(dst) if dst else "rc=%d" % rc)
    check("stderr 明确报未达标", "仍超上限" in err,
          [l for l in err.splitlines() if "仍超" in l][:1])

    print("== E. 小图：原样落盘，不做无意义重编码 ==")
    d = os.path.join(tmp, "e"); os.makedirs(d)
    rc, dst, err = run(small, d)
    check("走 SKIP 且扩展名保持 .png", rc == 0 and dst.lower().endswith(".png") and "SKIP" in err,
          os.path.basename(dst) if dst else "rc=%d" % rc)

    print("== F. 小图但被给了更小的上限：不许走 SKIP 蒙混 ==")
    d = os.path.join(tmp, "f"); os.makedirs(d)
    raw_small = os.path.getsize(small)
    rc, dst, err = run(small, d, ["--max-bytes", str(max(1, raw_small // 2))])
    check("产物字节数 ≠ 原图字节数（说明真去压了）", rc == 0 and dst and os.path.getsize(dst) != raw_small,
          "%dB → %dB" % (raw_small, os.path.getsize(dst)) if dst else "rc=%d" % rc)
    check("SKIP 分支未被误用", "SKIP" not in err, err.strip()[:60])

    print("== G. EXIF 摆正（老内联版完全没有这条，竖拍图会躺倒）==")
    # G1：会**走压缩**的横躺图（长边 2400 > 1920），orientation=6 表示要顺时针转 90°
    def rotated(path, w, h, orient=6):
        im = Image.frombytes("RGB", (w, h), os.urandom(w * h * 3))
        ex = Image.Exif(); ex[274] = orient
        im.save(path, "JPEG", quality=95, exif=ex)
        return path
    exif_src = rotated(os.path.join(tmp, "exif_big.jpg"), 2400, 600)
    d = os.path.join(tmp, "g"); os.makedirs(d)
    rc, dst, err = run(exif_src, d)
    ok = rc == 0 and dst and os.path.isfile(dst)
    check("退出码 0", ok, "rc=%d" % rc)
    if ok:
        with Image.open(dst) as out:
            check("压缩路径按 EXIF 摆正（600×2400 竖图，不是 2400×600 横图）",
                  out.size[1] > out.size[0], "%dx%d" % out.size)
    # G2：走 SKIP（原样落盘）的图不许把 orientation 标签弄丢——丢了浏览器就不摆正了
    exif_small = rotated(os.path.join(tmp, "exif_small.jpg"), 800, 200)
    d = os.path.join(tmp, "g2"); os.makedirs(d)
    rc, dst, err = run(exif_small, d)
    ok = rc == 0 and dst and os.path.isfile(dst)
    check("小图走 SKIP", ok and "SKIP" in err, os.path.basename(dst) if dst else "rc=%d" % rc)
    if ok:
        with Image.open(dst) as out:
            check("原样落盘仍保留 orientation 标签（=6）", (out.getexif() or {}).get(274) == 6,
                  "orientation=%s" % (out.getexif() or {}).get(274))

    print("")
    print("结果: %d/%d 通过" % (passed, passed + failed))
    import shutil
    shutil.rmtree(tmp, ignore_errors=True)
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
