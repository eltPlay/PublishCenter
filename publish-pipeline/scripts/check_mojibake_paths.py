# -*- coding: utf-8 -*-
"""
乱码路径名门禁 —— 「GBK 把 UTF-8 字节解了一遍」造出来的目录/文件名

背景（1020 实测）：工作区根下多出一个 `涓存椂鏂囦欢` 目录，它是 `临时文件` 这五个字的
UTF-8 字节被当成 GBK 解出来的串。`.gitignore` 第 60 行写的是 `临时文件/`——git 按字节
匹配路径，这个名字对不上号，于是里面 31 个文件（MeshCentral 测试实例的证书/库/日志）
一直挂在 `git status` 里报未跟踪。**症状不是报错，是"老有未提交的变更"**，人只会反复
看到一条看不懂的警告，实际什么都没坏。

判据（只认可反解的形态，不猜）：对每个名字按 GBK 编码回字节，再按 UTF-8 严格解码；
能干净解出、且解出的串含 ≥2 个汉字、与原名不同的，就是「UTF-8 被 GBK 误解」的产物。
正例反例都跑过：全工作区的正常中文名（临时文件/产物库/规范/工具脚本/发布管线…）都不命中，
因为它们的 GBK 字节里含 GBK 首字节落在 0x80-0xC1 或尾字节落在 0xC0-0xFF 的组合，
按 UTF-8 解必然报错（见 `--self-test` 里的绿例）。

另有一条只报黄、不判负的补充判据（1208 补）：**文件名含替换字符 U+FFFD 即报**——这种名字
的字节已经丢了，无法反解出「应为」，所以不要求能还原，只保证它不再被静默放过。

用法：
    runtime\\python\\python.exe publish-pipeline\\scripts\\check_mojibake_paths.py
    runtime\\python\\python.exe publish-pipeline\\scripts\\check_mojibake_paths.py --root D:\\other
    runtime\\python\\python.exe publish-pipeline\\scripts\\check_mojibake_paths.py --allow 某个合法名字
    runtime\\python\\python.exe publish-pipeline\\scripts\\check_mojibake_paths.py --self-test

退出码：0 = 未发现乱码路径名；1 = 发现（打印「现名 → 应为」）；2 = 参数/运行错误。
已挂 selfcheck「1ad」。扫 0 个目录按 fail-closed 处理（退 2）——分母缺失不给绿。
"""
import argparse
import os
import sys
import tempfile

# 扫名字不必进依赖/运行时树：那里几千个目录，且名字都是 ASCII
PRUNE_NAMES = {".git", "node_modules", "__pycache__", ".ruff_cache",
               "chrome-win64", "site-packages"}
PRUNE_PREFIX = ("runtime/node", "runtime/python", "runtime/git",
                "runtime/wheels", "runtime/libreoffice")

MAX_DEPTH = 8          # 相对根的最大层级（再深的业务名字不在本门禁射程）
CJK_LO, CJK_HI = 0x4E00, 0x9FFF
MIN_RECOVERED_CJK = 2  # 解出来不足 2 个汉字的，当偶然巧合放过（宁少勿错）


def _is_cjk(ch):
    return CJK_LO <= ord(ch) <= CJK_HI


def classify(name):
    """名字像不像「UTF-8 被 GBK 误解」。命中返回 (原名, 还原名)，否则 None。

    只认一种形态：整个名字都是汉字或 ASCII（乱码串的典型样貌），GBK 编回字节后
    能严格按 UTF-8 解开，且解出的串是另一串、含足够多汉字。
    """
    if not name or all(ord(c) < 0x80 for c in name):
        return None
    if not all(_is_cjk(c) or ord(c) < 0x80 for c in name):
        return None
    if sum(1 for c in name if _is_cjk(c)) < 1:
        return None
    try:
        raw = name.encode("gbk")
    except UnicodeEncodeError:
        return None
    try:
        fixed = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None
    if fixed == name:
        return None
    if sum(1 for c in fixed if _is_cjk(c)) < MIN_RECOVERED_CJK:
        return None
    return (name, fixed)


def scan_root(root, allow=()):
    """返回 (findings, fffd, dirs, files, pruned)。

    findings=[(相对路径, '目录'|'文件', 原名, 还原名)]＝可反解的「UTF-8 被 GBK 误解」；
    fffd=[(相对路径, '目录'|'文件', 名字)]＝名字里含替换字符 U+FFFD（已损坏、无法还原，
    只报黄，不判负；1208 补，专治「文件名字节丢了却没进任何门禁」的静默失效）。
    """
    findings, fffd = [], []
    dirs, files, pruned = 0, 0, 0
    allow = set(allow)
    root = os.path.abspath(root)
    for cur, subdirs, names in os.walk(root):
        rel = os.path.relpath(cur, root)
        keep = []
        for d in subdirs:
            r = d if rel == "." else (rel.replace(os.sep, "/") + "/" + d)
            if d in PRUNE_NAMES or r.startswith(PRUNE_PREFIX) or r.count("/") >= MAX_DEPTH:
                pruned += 1
                continue
            keep.append(d)
        subdirs[:] = keep

        for d in keep:
            dirs += 1
            relp = d if rel == "." else rel.replace(os.sep, "/") + "/" + d
            hit = classify(d)
            if hit and d not in allow:
                findings.append((relp, "目录", hit[0], hit[1]))
            if "\ufffd" in d and d not in allow:
                fffd.append((relp, "目录", d))
        for f in names:
            files += 1
            relp = f if rel == "." else rel.replace(os.sep, "/") + "/" + f
            hit = classify(f)
            if hit and f not in allow:
                findings.append((relp, "文件", hit[0], hit[1]))
            if "\ufffd" in f and f not in allow:
                fffd.append((relp, "文件", f))
    return findings, fffd, dirs, files, pruned


def report(findings, fffd, dirs, files, pruned, root):
    print("扫描 %s：%d 个目录名 / %d 个文件名（跳过 %d 个运行时/依赖目录）"
          % (root, dirs, files, pruned))
    if fffd:
        print("[WARN] 文件名含 U+FFFD（替换字符）%d 处——名字已损坏、无法自动还原；请人工确认改名："
              % len(fffd))
        for relp, kind, name in fffd[:20]:
            print("  %s %s" % (kind, relp))
        if len(fffd) > 20:
            print("  …（其余 %d 处略）" % (len(fffd) - 20))
    if not findings:
        print("[OK] 未发现乱码路径名（全部路径可被 `.gitignore` 按字面匹配）")
        return 0
    print("[NG] 乱码路径名 %d 处（UTF-8 字节被 GBK 解了一遍）——名字对不上 .gitignore，"
          "git 会长期报未跟踪：" % len(findings))
    for relp, kind, name, fixed in findings:
        print("  %s %s" % (kind, relp))
        print("      现名「%s」→ 应为「%s」" % (name, fixed))
    print("  处置：先确认里面没有还没归档的东西，再改名或删掉；改完 `git status` 应清零。"
          "若确属合法名字，用 --allow <名字> 登记（只登记确属合法的，别拿它盖住乱码）。")
    return 1


# —— 自测夹具：正反两向，证明「真能红」且「正常中文名不会误报」——
def self_test():
    fixture = tempfile.mkdtemp(prefix="mojibake-fixture-")
    checks = []

    def expect(label, got, want):
        flag = "[OK]" if got == want else "[NG]"
        checks.append(got == want)
        print("%s %-42s 期望=%-3s 实得=%-3s" % (flag, label, want, got))

    try:
        # ① 全是合法中文名 + ASCII 名：必须 0 命中（防误报）
        for n in ("临时文件", "产物库", "规范", "工具脚本", "发布管线", "data-20261020"):
            os.makedirs(os.path.join(fixture, n), exist_ok=True)
        f, _wf, d, fl, _ = scan_root(fixture)
        expect("① 合法中文/ASCII 名不误报", len(f), 0)
        expect("① 分母不是 0（扫到了目录）", d >= 6, True)

        # ② 乱码目录（1020 现场那个名字）：必须命中且还原正确
        bad = "临时文件".encode("utf-8").decode("gbk")
        expect("② 夹具名与 1020 现场逐字相同", bad, "涓存椂鏂囦欢")
        os.makedirs(os.path.join(fixture, bad, "mc-114-test", "data"), exist_ok=True)
        f, _, _, _, _ = scan_root(fixture)
        expect("② 乱码目录命中数", len(f), 1)
        expect("② 还原成原中文名", f[0][3] if f else "", "临时文件")
        expect("② 报的是目录不是文件", f[0][1] if f else "", "目录")

        # ③ 嵌在合法目录里、且是文件名：同样要抓（不只根目录）
        bad2 = "规范".encode("utf-8").decode("gbk")
        os.makedirs(os.path.join(fixture, "产物库"), exist_ok=True)
        with open(os.path.join(fixture, "产物库", bad2 + ".md"), "w", encoding="utf-8") as fh:
            fh.write("x")
        f, _, _, _, _ = scan_root(fixture)
        expect("③ 深层乱码文件名命中总数", len(f), 2)
        expect("③ 恢复出「规范.md」", sorted(x[3] for x in f), ["临时文件", "规范.md"])

        # ④ --allow 白名单能放行（给人一个明确的例外口）
        f, _, _, _, _ = scan_root(fixture, allow=(bad, bad2 + ".md"))
        expect("④ allow 登记后放行", len(f), 0)

        # ⑤ fail-closed：根不存在不许装绿
        try:
            f, _wf, d, _, _ = scan_root(os.path.join(fixture, "no-such-dir"))
            expect("⑤ 不存在的根 ⇒ 分母 0（调用方据此退 2）", d, 0)
        except OSError:
            expect("⑤ 不存在的根 ⇒ 抛错（调用方据此退 2）", True, True)

        # ⑥ 文件名含 U+FFFD（替换字符）：至少报黄，不要求能还原
        bad3 = "报告\ufffd草稿.md"
        with open(os.path.join(fixture, bad3), "w", encoding="utf-8") as fh:
            fh.write("x")
        f, wf, _, _, _ = scan_root(fixture)
        expect("⑥ 含 U+FFFD 的文件名被报黄", any(x[2] == bad3 for x in wf), True)
        expect("⑥ U+FFFD 不计入需还原的红项", any(x[2] == bad3 for x in f), False)
    finally:
        import shutil
        shutil.rmtree(fixture, ignore_errors=True)

    good = sum(1 for c in checks if c)
    print("\n自测 %d/%d %s" % (good, len(checks), "全通过" if good == len(checks) else "有失败"))
    return 0 if good == len(checks) else 1


def main():
    ap = argparse.ArgumentParser(description="乱码路径名门禁（GBK 误解 UTF-8）")
    ap.add_argument("--root", default=None, help="扫描根（缺省＝本脚本所在工作空间根，由脚本位置自反推）")
    ap.add_argument("--allow", action="append", default=[], help="登记为合法的名字（可多次；按名字精确匹配）")
    ap.add_argument("--self-test", action="store_true", help="跑内置正反自测")
    args = ap.parse_args()

    if args.self_test:
        return self_test()

    root = args.root
    if not root:
        # 脚本位于 <根>/publish-pipeline/scripts/ ⇒ 上两级就是根（不写死盘符，副本里照样对）
        root = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
    if not os.path.isdir(root):
        print("[error] 扫描根不存在：%s" % root)
        return 2

    findings, fffd, dirs, files, pruned = scan_root(root, args.allow)
    if dirs + files == 0:
        print("[error] 扫了 0 个目录/文件（根=%s）——分母缺失，本门禁不在这种输入上给绿" % root)
        return 2
    return report(findings, fffd, dirs, files, pruned, root)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001
        print("[error] %s: %s" % (type(e).__name__, e))
        sys.exit(2)
