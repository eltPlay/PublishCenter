# shrink_image.py —— 配图压缩的**唯一正本**（长边/质量/EXIF 规则 + 可选体积兜底）
#
# 为什么要有它：9876「人工补发」允许直接传图，而用户手里多是手机拍的原图或微信截图
#   （常见 3–8 MB、长边 4000+ px）。原样入库既撑大配图库、也拖慢上传响应；而只做"超限就拒绝"
#   会让人反复去别处压图。这里统一压到**长边 ≤1920 px**（博客/资讯站正文图的通用上限），
#   质量 88，肉眼无损、体积通常降到 1/5~1/10。
#
# 用法：
#   runtime\python\python.exe publish-pipeline\scripts\shrink_image.py <in> <outdir> [--max-bytes N]
#   成功：把压缩结果写进 outdir（文件名沿用原名，扩展名按有无透明通道决定），
#        并把**输出文件的绝对路径**打印到 stdout 最后一行（调用方读这一行）。
#   失败：原因写 stderr、退出码 1（调用方回退用原图，不因压缩失败而丢稿）。
#
# 口径：
#   · 先按 EXIF 摆正方向（手机竖拍的图不摆正会躺倒——ImageOps.exif_transpose）
#   · 长边 >1920 才缩放（小图不动，避免无意义重编码）
#   · 有透明通道（RGBA/LA/P 带透明）→ 保持 PNG；否则一律存 JPEG（体积小得多）
#   · 已小于 1920 且体积 <800 KB：原样落盘（不再编码，省时间也避免二次损失）
#     ——⚠ 给了 --max-bytes 时，只有原图本身也 ≤N 才允许"原样落盘"，否则必须压
#   · --max-bytes N（0920 增）：在上面那道之后再按**平台体积上限**兜底，逐级降质量→降尺寸，
#     取第一个满足 N 的产物；一路压到底仍不满足就写最小档并在 stderr 明说（不假装成功）
#
# ⚠ 0920 合并来龙去脉：CLI 发布链路（lib/helpers.js 的 shrinkImageIfNeeded）此前自带一份
#   **内联 Python**：只按体积试缩放×质量档、**既不摆正 EXIF 也没有长边上限**——同一张 4000×3000
#   的图从 9876 传会缩到 1920，从 CLI 走只降质量、仍是 4000 px 宽，两套结果各说自己是"自动压缩"。
#   现在体积兜底作为本脚本的一个参数并入，helpers.js 改为调本文件；**规则只这一处**。
import io
import os
import sys

try:
    # ⚠ 必须在模块层导入：_fit_bytes() 要用 Image.LANCZOS，而原来那版是在 main() 里 import 的
    #   （那时只有 main 用得到，抽函数后就成了 NameError——自测会当场炸出来）
    from PIL import Image, ImageOps
    _PIL_ERR = None
except Exception as e:            # 缺 Pillow 时不炸在导入期，留给 main 报「用 runtime python 跑」
    Image = None
    ImageOps = None
    _PIL_ERR = str(e)

LONG_EDGE = 1920
QUALITY = 88
KEEP_AS_IS_BYTES = 800 * 1024
# 体积兜底档位（从 lib/helpers.js 的内联脚本搬过来；先降质量、再降尺寸，取第一个满足上限的）
LADDER_SCALES = [1.0, 0.85, 0.7, 0.55, 0.42]
LADDER_QUALITIES = [88, 80, 72, 64, 55]


def _flag(argv, name, cast=int):
    if name in argv:
        i = argv.index(name)
        if i + 1 < len(argv):
            return cast(argv[i + 1])
    return None


def _fit_bytes(img, max_bytes, has_alpha):
    """按「先降质量、再降尺寸」逐级试，返回 (bytes, scale, quality, 是否达标)。

    ⚠ 即使一档都没达标，也返回**试过的最小那档**（而不是 None）：调用方在"压到底仍超限"时
      拿到的是最接近能用的产物 + 明确的未达标标记，比原地放弃有用；绝不假装成功。
    """
    def _variants():
        for s in LADDER_SCALES:
            im2 = img if s >= 1.0 else img.resize(
                (max(1, int(round(img.size[0] * s))), max(1, int(round(img.size[1] * s)))), Image.LANCZOS)
            if has_alpha:
                # PNG 没有质量档，只能降尺寸；透明通道不能压成 JPEG（会糊出底色）
                buf = io.BytesIO()
                im2.convert('RGBA').save(buf, 'PNG', optimize=True)
                yield buf.getvalue(), s, 'png-optimize'
            else:
                for q in LADDER_QUALITIES:
                    buf = io.BytesIO()
                    im2.convert('RGB').save(buf, 'JPEG', quality=q, optimize=True, progressive=True)
                    yield buf.getvalue(), s, q

    smallest = None
    for data, s, q in _variants():
        if len(data) <= max_bytes:
            return data, s, q, True
        if smallest is None or len(data) < len(smallest[0]):
            smallest = (data, s, q)
    return smallest[0], smallest[1], smallest[2], False


def main():
    if len(sys.argv) < 3:
        print('用法: shrink_image.py <in> <outdir> [--max-bytes N]', file=sys.stderr)
        return 2
    src, outdir = sys.argv[1], sys.argv[2]
    max_bytes = _flag(sys.argv, '--max-bytes')
    if not os.path.exists(src):
        print('文件不存在: ' + src, file=sys.stderr)
        return 1
    if Image is None:
        print('缺 Pillow（用 runtime\\python\\python.exe 跑）：' + _PIL_ERR, file=sys.stderr)
        return 1
    try:
        os.makedirs(outdir, exist_ok=True)
        raw = os.path.getsize(src)
        img = Image.open(src)
        img = ImageOps.exif_transpose(img)
        w, h = img.size
        long_edge = max(w, h)
        has_alpha = img.mode in ('RGBA', 'LA') or (img.mode == 'P' and 'transparency' in img.info)

        base = os.path.splitext(os.path.basename(src))[0]
        # 小图且体积不大（且没给体积上限，或原图本来就在上限内）→ 原样落盘（扩展名保持）
        if long_edge <= LONG_EDGE and raw <= KEEP_AS_IS_BYTES and (max_bytes is None or raw <= max_bytes):
            ext = os.path.splitext(src)[1].lower()
            dst = os.path.join(outdir, base + ext)
            with open(src, 'rb') as fi, open(dst, 'wb') as fo:
                fo.write(fi.read())
            print('SKIP %dx%d %dB → %s' % (w, h, raw, dst), file=sys.stderr)
            print(dst)
            return 0

        if long_edge > LONG_EDGE:
            ratio = LONG_EDGE / float(long_edge)
            img = img.resize((max(1, int(round(w * ratio))), max(1, int(round(h * ratio)))), Image.LANCZOS)

        note = ''
        if has_alpha:
            dst = os.path.join(outdir, base + '.png')
            img.convert('RGBA').save(dst, 'PNG', optimize=True)
        else:
            dst = os.path.join(outdir, base + '.jpg')
            img.convert('RGB').save(dst, 'JPEG', quality=QUALITY, optimize=True, progressive=True)

        # 体积兜底：长边已经 ≤1920 了，还超平台上限就继续降档
        if max_bytes is not None and os.path.getsize(dst) > max_bytes:
            data, scale, quality, fits = _fit_bytes(img, max_bytes, has_alpha)
            with open(dst, 'wb') as fo:
                fo.write(data)
            if fits:
                note = ' 体积兜底→缩放%d%% %s' % (round(scale * 100), quality)
            else:
                note = ' ⚠已压到最小档(%dB)仍超上限 %dB' % (len(data), max_bytes)
                print('⚠ 压到最小档 %dB 仍超上限 %dB（缩放%d%% %s）——平台可能仍会拒收'
                      % (len(data), max_bytes, round(scale * 100), quality), file=sys.stderr)

        print('OK %dx%d %dB → %dx%d %dB%s %s' % (
            w, h, raw, img.size[0], img.size[1], os.path.getsize(dst), note, dst), file=sys.stderr)
        print(dst)
        return 0
    except Exception as e:
        print('压缩失败: ' + str(e), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
