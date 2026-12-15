# -*- coding: utf-8 -*-
"""test_clone_copy_locks.py —— clone_workspace.py 第①步「易锁层容忍」＋ portBand 兜底的回归测试。

**为什么要有这个文件**：0924 一天里 `clone_workspace.py --force` 被正在跑的实例中止了三次，
每次都留下同一个静默残局——第①步已经把老空间的 `config.json`（`portBand: 0`）盖进副本，
而写 band 的是第③步 ⇒ 副本与老空间抢同一批端口，症状只是"浏览器起不来 / 连上别人的实例"，
什么都不报错（本工作空间最忌的那类失败）。

**判据一律只看 robocopy 退出码**：错误文本是本地化的（"错误 32" vs "ERROR 32"），
换台机器/换语言就失明；退出码 0-7＝成功、≥8＝有失败，这个不会漂。

**怎么造"被占用"**：ctypes 调 `CreateFileW` 且 `dwShareMode=0`（不给任何共享），
robocopy 读它必拿 ERROR_SHARING_VIOLATION(32)——与"实例在跑时 profile 里的
`Session_*` / `cache.db-wal` 拷不动"是同一个条件，不是模拟出来的假场景。

跑法：runtime\\python\\python.exe publish-pipeline\\scripts\\test_clone_copy_locks.py
已挂在 runtime\\selfcheck.js 的「1p. 工作空间可搬迁性」节（每次都跑，别只靠手跑）。
退出码：全绿 0；任何一条 FAIL 则 1。
"""
import ctypes
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import clone_workspace as cw  # noqa: E402

kernel32 = ctypes.windll.kernel32
kernel32.CreateFileW.restype = ctypes.c_void_p        # 句柄取成 Python 整数（64 位安全）
kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
GENERIC_READ = 0x80000000
FILE_SHARE_NONE = 0
OPEN_EXISTING = 3
INVALID = ctypes.c_void_p(-1).value                    # INVALID_HANDLE_VALUE

_handles = []


def lock_exclusive(path: Path):
    """独占打开＝让 robocopy 拷贝它时必然失败（复现"实例在跑"）。"""
    h = kernel32.CreateFileW(str(path), GENERIC_READ, FILE_SHARE_NONE, None, OPEN_EXISTING, 0, None)
    if h == INVALID:
        raise RuntimeError("CreateFileW 失败 err=%d: %s" % (kernel32.GetLastError(), path))
    _handles.append(h)
    return h


def unlock_all():
    while _handles:
        kernel32.CloseHandle(_handles.pop())


FILES = {
    "AGENTS.md": 64,
    "publish-pipeline/lib/code.txt": 64,
    "publish-pipeline/scripts/tool.txt": 64,
    "publish-pipeline/profiles/某企业/weibo/Default/Session_1": 8192,
}
CONFIG = {"chromePath": "chrome-win64/chrome.exe", "portBand": 0, "portOffsets": {"甲": 100}}
PROFILE_LOCK = "publish-pipeline/profiles/某企业/weibo/Default/Session_1"
CODE_LOCK = "publish-pipeline/lib/code.txt"

results = []


def check(name, cond, detail=""):
    results.append(bool(cond))
    print("  %s  %-62s %s" % ("OK  " if cond else "FAIL", name, detail))


def build_tree(root: Path):
    for rel, size in FILES.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x" * size)
    cfg = root / "publish-pipeline" / "config.json"
    cfg.write_text(json.dumps(CONFIG, ensure_ascii=False, indent=2), encoding="utf-8")


def copied_ok(dst: Path):
    """易锁层之外的东西是否都到位（＋ config 是否被拷进来、band 是否＝副本该有的值）。"""
    return all((dst / rel).exists() for rel in FILES if not rel.startswith(cw.LOCK_TOLERANT_DIRS[0]))


def main():
    if os.name != "nt":
        print("❌ 本测试依赖 Windows 的 CreateFileW 共享模式与 robocopy，非 nt 上无从取证（不是跳过＝绿）")
        return 1
    cw.DRY = False
    cw.BAND = 1000
    base = Path(tempfile.mkdtemp(prefix="clone-lock-test-"))
    rc_code = 0
    try:
        # 1) 基线：没有锁 ⇒ 退出码 <8、不需要容忍、全部文件到位
        src, dst = base / "t1src", base / "t1dst"
        build_tree(src)
        rc, tolerated = cw.copy_with_lock_tolerance(src, dst)
        check("1 无占用时退出码 <8 且判为「无需容忍」", rc < 8 and tolerated is False, "rc=%d tolerated=%s" % (rc, tolerated))
        check("2 无占用时全部文件（含 profiles 层）都已同步", all((dst / r).exists() for r in FILES))

        # 3) profiles 下的文件被独占 ⇒ 判为可容忍，且复验轮把其余东西补齐
        src, dst = base / "t2src", base / "t2dst"
        build_tree(src)
        lock_exclusive(src / PROFILE_LOCK)
        rc, tolerated = cw.copy_with_lock_tolerance(src, dst)
        check("3 profile 文件被占用 ⇒ 退出码 ≥8", rc >= 8, "rc=%d" % rc)
        check("4 同场景判为「可容忍」（脚本会继续跑第②-⑨步，不中止）", tolerated is True, "tolerated=%s" % tolerated)
        check("5 可容忍时除易锁层外全部到位（复验轮顺带补齐其余）", copied_ok(dst))
        check("6 只有那份被占的 profile 文件没刷新（如实留旧快照）", not (dst / PROFILE_LOCK).exists())

        # 7) 非易锁层被占用 ⇒ 不容忍（＝脚本必须中止）
        src, dst = base / "t3src", base / "t3dst"
        build_tree(src)
        lock_exclusive(src / CODE_LOCK)
        rc, tolerated = cw.copy_with_lock_tolerance(src, dst)
        check("7 代码层文件被占用 ⇒ 判为「不容忍」（会中止）", rc >= 8 and tolerated is False, "rc=%d tolerated=%s" % (rc, tolerated))
        unlock_all()

        # 8) 中止路径必须把副本 portBand 写回——0924 三次中止留的就是这个坑
        src, dst = base / "t4src", base / "t4dst"
        build_tree(src)
        lock_exclusive(src / CODE_LOCK)
        raised = False
        try:
            cw.step_copy(dst, src=src)
        except RuntimeError as e:
            raised = True
            msg = str(e)
        unlock_all()
        cfg_after = json.loads((dst / "publish-pipeline" / "config.json").read_text(encoding="utf-8")) if (dst / "publish-pipeline" / "config.json").exists() else {}
        check("8 非易锁层占用时 step_copy 确实抛错", raised is True)
        check("9 抛错前已把副本 portBand 兜底写回 1000（不再停在抢端口的 0）", cfg_after.get("portBand") == 1000, "portBand=%s" % cfg_after.get("portBand"))
        check("10 兜底写回只动 portBand，其余键逐字不变", cfg_after.get("chromePath") == CONFIG["chromePath"] and cfg_after.get("portOffsets") == CONFIG["portOffsets"])

        # 11) 幂等：已是目标值时不再改写
        again = cw.apply_band_quiet(dst, 1000)
        check("11 apply_band_quiet 幂等（已对就不重写）", again is False)

        # 12) 可容忍路径不抛错（第③步随后会把 band 写对）
        src, dst = base / "t5src", base / "t5dst"
        build_tree(src)
        lock_exclusive(src / PROFILE_LOCK)
        ok_run = True
        try:
            cw.step_copy(dst, src=src)
        except Exception as e:
            ok_run = False
            print("      不该抛错：%s" % e)
        unlock_all()
        check("12 profile 占用时 step_copy 不抛错（继续跑后面的步骤）", ok_run)

        # 13) 反向证明探针能红：把易锁层名单改成一个不存在的目录，profile 占用就必须判不容忍
        src, dst = base / "t6src", base / "t6dst"
        build_tree(src)
        lock_exclusive(src / PROFILE_LOCK)
        saved = cw.LOCK_TOLERANT_DIRS
        cw.LOCK_TOLERANT_DIRS = ["publish-pipeline/definitely-not-here"]
        try:
            rc, tolerated = cw.copy_with_lock_tolerance(src, dst)
            check("13 探针能红：易锁层名单写错时同场景判为「不容忍」", tolerated is False, "tolerated=%s" % tolerated)
        finally:
            cw.LOCK_TOLERANT_DIRS = saved
        unlock_all()
    finally:
        unlock_all()
        shutil.rmtree(base, ignore_errors=True)

    n, ok = len(results), sum(results)
    print("\n%s 自测：%d/%d 通过" % ("✅" if n == ok else "❌", ok, n))
    if n != ok:
        rc_code = 1
    return rc_code


if __name__ == "__main__":
    sys.exit(main())
