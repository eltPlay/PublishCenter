# -*- coding: utf-8 -*-
"""clone_workspace.py —— 平行开发副本生成器（方案 M3）。

**要解决的问题**：要一个"和老工作空间同机共存、互不干扰"的副本时，手工拷贝必然漏项——
漏 `publish-pipeline/auth-state/` = 全部平台重新授权；漏 `/XJ` = `.agents\\skills` 被拷成真目录、
skill 正本从此分叉；忘了改端口 band = 副本与老空间抢同一批端口（**不报错**，只表现为"浏览器起不来/
连上了别人的实例"）；（0924 起少一项：写时硬门的宿主 ZCode 已卸载，`.zcode\\config.json` 不复存在，
   规则完整性只剩 `check_rule_integrity.js` + `selfcheck`「1h」，副本与正本一样要手工跑。）
本脚本把这些步骤固化成一条命令，可 `--dry-run` 预演、可重跑。

**⚠ 不走整体包**：`make_full_package.py` 默认排除 `credentials.json` / `cred1,2.json` /
  `progress.json` / `auth-state/`，`profiles` 只写骨架——那是为**跨机**迁移设计的（跨机 DPAPI
  必解不开）。本机同用户克隆要的恰恰是**裸拷**（含 profiles、auth-state、凭据、.git、node_modules）。

用法：
  runtime\\python\\python.exe publish-pipeline\\scripts\\clone_workspace.py --dest D:\\PublishHub-dev [--band 1000] [--dry-run] [--force] [--geo-off] [--reset-ledgers]

  --dest      副本目标目录（必须不存在或为空；不许是本工作空间本身、也不许相互嵌套）
  --band      端口段偏移（默认 1000；**0 等于没隔离，会与老空间抢端口**，服务端口跨度约 9222-9877 故建议 ≥1000）
  --dry-run   只打印"要拷什么/清什么/建什么/改什么"，一个字节都不动
  --force     目标目录已存在且非空时也继续（默认拒绝）
  --geo-off   在副本里写 `临时文件\\geo_disabled` 标记（GEO 守卫，方案 M2 的选项 A）。
              ⚠ **默认不写**：真正的守卫（5 个 GEO 脚本认这个标记并以退出码 6 停下）属 M2、**尚未落地**，
                现在写它只会给人"GEO 已关"的错觉（标记无人读＝不报错的失败形态）。
  --reset-ledgers  连累积账本一起清（见第 ② 步）。**默认保留**：删累积账本不是"更干净"，
              而是打开两种花钱且不报错的失败形态（副本重发已交付批次 / 在老空间当天已跑完后重跑一轮）。

步骤（每步都打印做了什么）：
  1 裸拷   robocopy /E /XJ /COPY:DAT /R:1 /W:1（含 profiles/auth-state/凭据/.git/node_modules/chrome-win64）
           ⚠ 只有 `publish-pipeline/profiles/`（各平台 Chrome 运行时文件，实例在跑就被独占）允许"拷不动"：
             撞它时脚本会再跑一轮**排除该层**的复验（判据只看退出码，错误文本是本地化的不可靠），
             复验干净＝只记告警、继续跑第②-⑨步；复验仍失败＝代码/配置没拷全，中止。
             0924 的坑：原先任何 ≥8 都直接中止，而第①步已把老空间的 config.json（portBand=0）盖进副本、
             写 band 的是第③步 ⇒ 中止三次就把副本留在"与老空间抢端口"状态三次（不报错）。现由第①步兜底写回、
             第⑨步回读断言；要测发布/授权链路仍应等在跑实例空闲后重跑一次，让 profile 层也刷新。
  2 清零   当日运行态：progress.json、input/*、out/*、临时文件/*。
           ⚠ **累积账本默认保留**（example_b-batch-ledger / daily-run-log / skip-days / 根 website_progress）——
             它们不是当日运行态，删了会让副本重发已交付批次、或在老空间当天已跑完时再跑一轮（不报错）；
             `--reset-ledgers` 才是方案 M3 第 2 步"全清"的字面行为。
  3 写 band  副本 config.json 的 portBand
  4 重建联接 副本 `.agents\\skills` -> **副本自己的** `.workbuddy\\skills`（整目录 junction；不要逐 skill 建）
  5 搬记忆   Agent 记忆库正本在 `产物库\\文档\\Agent记忆库\\`（0924 迁入，随裸拷一起带走）；
            ⚠ 副本要用还得给副本自己的 Qoder 项目记忆位建整目录联接（项目键按副本路径派生，这里建不了）
  6 GEO 守卫（--geo-off 才做）
  7 重写钩子 （0924 起空转）副本 `.zcode\\config.json` 按副本根重写——宿主已卸载、正本已无这份配置，
            这一步现在只会打印"跳过"；将来给别的宿主挂 rule_guard 时改这里
  8 报任务   列出本机 `\\WorkBuddy-*` 计划任务及其动作路径（**只报告不注册**：两个回收器 + 两个页面
           9876/10876 互相分不清，副本要测请自己在副本内注册自己的名字与端口、测完删掉）
  9 验收   在副本内跑可搬迁性门禁（硬 0 才过）与端口自测；selfcheck 只报告不判负（副本有已知红项：
           OS 侧 9876 登记与 band 都是"老空间形态"，属预期）

回滚：副本是一个独立目录，删掉即可（先 `cmd /c rmdir` 摘掉 junction，别用 `Remove-Item -Recurse` 删 junction）。
本脚本**只读老工作空间**（除了读文件，不写、不删源侧任何东西）。
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

WS = Path(__file__).resolve().parents[2]
PIPE = "publish-pipeline"

# 当日运行态：清了副本才从「今天从哪儿接着跑」归零（＝方案 M3 第 2 步的 `progress.json`/`input`/`out`/`临时文件`）
RESET_FILES = [
    f"{PIPE}/progress.json",
]
RESET_DIRS = [f"{PIPE}/input", f"{PIPE}/out", "临时文件"]
# ⚠ **累积账本 ≠ 当日运行态**：它们记的是「已经交付/已经跑过什么」，删掉不是"更干净"，而是打开两种
#   花钱且不报错的失败形态——`example_b-batch-ledger` 一删，副本里的每日任务会从第 01 批重新抽 docx
#   （重复投放 25 篇 ≈ ¥74）；`daily-run-log` 一删，副本会在**老空间当天已跑完**的情况下再跑一轮；
#   `skip-days` 是"某天不跑"的**声明**，删了等于把声明的停跑日作废。
#   所以默认**保留**（与方案里 `website_progress.json` 那条保留的理由完全同源）。
#   要方案的"全清"字面行为就加 `--reset-ledgers`。
CUMULATIVE_LEDGERS = [
    (f"{PIPE}/example_b-batch-ledger.json", "已交付批次台账——删了副本会从第 01 批重发（重复投放 25 篇 ≈ ¥74）"),
    (f"{PIPE}/daily-run-log.json", "同日防重台账——删了副本会在老空间当天已跑完时再跑一轮"),
    (f"{PIPE}/skip-days.json", "跳过日**声明**——删了等于把声明的停跑日作废"),
    ("website_progress.json", "官网内容跨批选题去重账本——删了选题会重复"),
]
DRY = False
# --band 的取值（main 里赋值）。第①步需要它：中止时也得把副本 portBand 写回，
# 否则副本停在老空间那份 config.json 的 0 上＝与老空间抢端口（不报错）。
BAND = None


def say(msg=""):
    print(("[dry-run] " if DRY else "") + msg)


def sh(cmd, cwd=None, check=True):
    r = subprocess.run(cmd, cwd=str(cwd) if cwd else None, capture_output=True, text=True, errors="replace")
    if check and r.returncode != 0:
        raise RuntimeError("命令失败(%d): %s\n%s\n%s" % (r.returncode, " ".join(map(str, cmd)), r.stdout[-2000:], r.stderr[-2000:]))
    return r


def dir_size(p: Path) -> int:
    total = 0
    for root, dirs, files in os.walk(p):
        dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(root, d))]
        for f in files:
            fp = os.path.join(root, f)
            try:
                if not os.path.islink(fp):
                    total += os.path.getsize(fp)
            except OSError:
                pass
    return total


def human(n):
    for u in ("B", "KB", "MB", "GB"):
        if n < 1024 or u == "GB":
            return "%.1f %s" % (n, u) if u != "B" else "%d B" % n
        n /= 1024


def is_junction(p: Path) -> bool:
    try:
        st = os.lstat(p)
    except OSError:
        return False
    return p.is_symlink() or bool(getattr(st, "st_reparse_tag", 0))


# ---------------------------------------------------------------- 步骤
def step_guard(dest: Path, force: bool):
    src = WS.resolve()
    d = dest.resolve()
    if d == src:
        raise SystemExit("❌ --dest 就是本工作空间，停手")
    if src in d.parents or d in src.parents:
        raise SystemExit("❌ 副本与工作空间相互嵌套（%s / %s）：裸拷会把自己拷进去，停手" % (src, d))
    if not str(d.drive):
        raise SystemExit("❌ --dest 要是绝对路径")
    if d.exists() and any(d.iterdir()) and not force:
        raise SystemExit("❌ 目标目录已存在且非空：%s（确认可覆盖后加 --force）" % d)
    if os.name != "nt":
        raise SystemExit("❌ 本脚本依赖 robocopy 与 NTFS junction，只能在 Windows 上跑")


# ⚠ 只有这一层允许"被占用拷不动"：各平台的 Chrome profile 里全是运行时文件
#   （`Default\Sessions\Session_*`、`Sessions_Encrypted\Tabs_*`、`GPUPersistentCache\...\cache.db-wal`），
#   只要该企业×平台的实例在跑就被独占。robocopy 撞它会**返回 ≥8 并让整轮中止**——
#   而写 portBand 的是第③步，中止时第①步已把老空间的 config.json（portBand=0）盖进副本，
#   副本于是**静默与老空间抢同一批端口**（0924 一天中止三次、三次都留这个状态）。
LOCK_TOLERANT_DIRS = ["%s/profiles" % PIPE]


def run_robocopy(src, dst, exclude_dirs=(), retries=1, wait=1):
    """跑一次 robocopy，只回退出码（0-7＝成功）。判据一律用退出码——输出文本是本地化的，
    解析「错误 32 / ERROR 32」这种字符串换台机器就失明，退出码不会。"""
    cmd = ["robocopy", str(src), str(dst), "/E", "/XJ", "/COPY:DAT",
           "/R:%d" % retries, "/W:%d" % wait, "/NFL", "/NDL", "/NP"]
    for rel in exclude_dirs:
        cmd += ["/XD", str(Path(src) / rel)]
    return subprocess.run(cmd, capture_output=True, text=True, errors="replace").returncode


def copy_with_lock_tolerance(src, dst):
    """返回 (首轮退出码, 是否可容忍)。

    可容忍＝首轮 ≥8，但**排除易锁层之后的复验轮 <8** ⇒ 失败项全在易锁层里，其余已经同步干净。
    复验轮仍 ≥8 ⇒ 代码/配置没拷全（或还有别的坑），调用方必须中止。
    复验轮顺带把易锁层以外的漏项补齐，所以"可容忍"这一支里除 profile 之外的东西是新的。"""
    rc = run_robocopy(src, dst)
    if rc < 8:
        return rc, False
    verify_rc = run_robocopy(src, dst, exclude_dirs=LOCK_TOLERANT_DIRS, retries=0, wait=0)
    return rc, verify_rc < 8


def apply_band_quiet(dest: Path, band: int):
    """中止路径上的兜底：把副本 config.json 的 portBand 写回，别把副本留在抢端口状态。"""
    cfg = dest / PIPE / "config.json"
    if not cfg.exists():
        return False
    with open(cfg, encoding="utf-8") as f:
        c = json.load(f)
    if c.get("portBand") == band:
        return False
    c["portBand"] = band
    with open(cfg, "w", encoding="utf-8") as f:
        f.write(json.dumps(c, ensure_ascii=False, indent=2) + "\n")
    return True


def step_copy(dest: Path, src=None):
    """`src` 只为自测注入小树（锁文件中止路径）；生产走默认的当前工作空间。"""
    band = BAND if BAND is not None else 1000
    root = Path(src) if src else WS
    say("① 裸拷  %s  ->  %s" % (root, dest))
    say("   robocopy /E /XJ /COPY:DAT /R:1 /W:1 /NFL /NDL /NP")
    say("   ⚠ /XJ = 不跟随 junction（`.agents\\skills` 不会被拷成真目录，第 ④ 步重建）")
    size = dir_size(root)
    say("   源体积（不含 junction 内部）：%s" % human(size))
    if DRY:
        say("   （dry-run 不看副本，只报易锁层约定：%s 下的文件被在跑实例占用时按告警处理，不中止）"
            % "/".join(LOCK_TOLERANT_DIRS))
        return
    dest.mkdir(parents=True, exist_ok=True)
    rc, tolerated = copy_with_lock_tolerance(root, dest)
    if rc >= 8 and not tolerated:
        fixed = apply_band_quiet(dest, band)
        raise RuntimeError(
            "robocopy 退出码 %d，且**排除易锁层 %s 后复验仍失败** ⇒ 代码/配置没拷全，停手。\n"
            "  逐条错误请手工复跑同一条 robocopy（不带 /NFL /NDL）查看；别改判据硬闯。\n"
            "  副本 portBand：%s" % (rc, "/".join(LOCK_TOLERANT_DIRS),
                                    "已兜底写回 %d" % band if fixed else "无需写回（本来就是 %d）" % band))
    if rc >= 8:
        say("   ⚠ 第①步退出码 %d（有文件被占用），但**排除 %s 后复验干净** ⇒ 只有各平台 Chrome profile"
            % (rc, "/".join(LOCK_TOLERANT_DIRS)))
        say("      的运行时文件（Session_*/Tabs_*/cache.db-wal）没刷新——它们由**正在跑的授权/发布实例**独占。")
        say("      副本里那一层＝上一次的旧快照：**要测发布/授权链路就先等实例空闲（回收器默认 30 分钟）重跑一次**，")
        say("      否则副本用的可能是旧登录态。其余八步照跑（portBand 由第③步写回，中止才有的抢端口风险已消除）。")
        return
    say("   robocopy 退出码 %d（0-7 = 成功）" % rc)


def step_reset(dest: Path, reset_ledgers: bool):
    say("② 清零当日运行态（副本从「今天从哪儿接着跑」归零）")
    for rel in RESET_FILES:
        p = dest / rel
        say("   删文件 %s%s" % (rel, "" if p.exists() or DRY else "（不存在，跳过）"))
        if not DRY and p.exists():
            p.unlink()
    for rel in RESET_DIRS:
        p = dest / rel
        say("   清空目录 %s/ 并重建（里面全是当日产物）" % rel)
        if not DRY:
            if p.exists():
                shutil.rmtree(p)
            p.mkdir(parents=True, exist_ok=True)
    say("   累积账本：%s" % ("**--reset-ledgers：连它们一起清**（方案 M3 第 2 步的字面行为）" if reset_ledgers else "**默认保留**（有意留的，不是漏了）"))
    for rel, why in CUMULATIVE_LEDGERS:
        p = dest / rel
        if reset_ledgers:
            say("      清 %s（%s）" % (rel, why))
            if not DRY and p.exists():
                p.unlink()
        else:
            say("      留 %s —— %s" % (rel, why))
    if not reset_ledgers:
        say("   ⚠ 想按方案字面「全部清零」：加 `--reset-ledgers`（**那时副本会重发已交付批次**，请确认这是你要的）")


def step_band(dest: Path, band: int):
    cfg = dest / PIPE / "config.json"
    say("③ 写端口 band = %d  ->  %s" % (band, cfg))
    if band == 0:
        say("   ⚠ band=0 **等于没隔离**：副本会与老空间抢同一批端口（症状是浏览器起不来/连上别人的实例，不报错）")
    elif band < 1000:
        say("   ⚠ band=%d 偏小：服务端口跨度约 9222-9877，太小会与基号保留端口重叠（ports.validate() 会报）" % band)
    if DRY:
        return
    with open(cfg, encoding="utf-8") as f:
        c = json.load(f)
    old = c.get("portBand")
    c["portBand"] = band
    with open(cfg, "w", encoding="utf-8") as f:
        f.write(json.dumps(c, ensure_ascii=False, indent=2) + "\n")
    say("   portBand %s -> %d（服务端口：发布中心 %d / GEO %d / 图床 %d / 官网 %d）"
        % (old, band, 9876 + band, 9222 + band, 8791 + band, 9255 + band))


def step_junction(dest: Path):
    link = dest / ".agents" / "skills"
    target = dest / ".workbuddy" / "skills"
    say("④ 重建 skill 联接  %s  ->  %s（整目录 junction）" % (link, target))
    say("   ⚠ 必须整目录联接：`readdirSync` 对**子项** junction 报 isDirectory()=false，遍历器会静默走不到 SKILL.md")
    if DRY:
        return
    if not target.is_dir():
        raise RuntimeError("副本里没有 %s —— 裸拷不完整，停手" % target)
    if link.exists() or is_junction(link):
        if is_junction(link):
            sh(["cmd", "/c", "rmdir", str(link)])          # 只摘链接；别用 Remove-Item -Recurse
            say("   已摘掉原有联接")
        elif link.is_dir():
            shutil.rmtree(link)                            # /XJ 下不该出现；真出现了说明是实体副本，删掉改联接
            say("   ⚠ 原先是**实体目录**（/XJ 没生效？）已删掉改联接——正本在 .workbuddy\\skills")
        else:
            link.unlink()
    link.parent.mkdir(parents=True, exist_ok=True)
    r = sh(["powershell", "-NoProfile", "-Command",
            "New-Item -ItemType Junction -Path '%s' -Target '%s' | Out-Null" % (link, target)])
    if not link.exists():
        raise RuntimeError("junction 没建起来：%s\n%s" % (link, r.stderr[-500:]))
    say("   已建联接（子项在遍历时是真目录 ⇒ CLI 能发现 SKILL.md）")


def qoder_memory_pairs(dest: Path):
    """同机 Qoder 项目记忆：按目录名派生（`<工作空间>` -> `<盘>--<目录名>`）。"""
    home = Path(os.environ.get("USERPROFILE") or Path.home())
    src_name = str(WS).replace(":", "-").replace("\\", "-")
    dst_name = str(dest).replace(":", "-").replace("\\", "-")
    out = []
    for base in (".qoder", ".qoder-cn"):
        root = home / base / "projects"
        if (root / src_name).is_dir():
            out.append((root / src_name, root / dst_name, base))
    return out


def step_memory(dest: Path):
    say("⑤ 搬同机 Qoder 项目记忆（按路径派生）")
    pairs = qoder_memory_pairs(dest)
    if not pairs:
        say("   本机没找到 Qoder 项目记忆目录（%s\\.qoder{,-cn}\\projects\\<派生名>）——跳过（**机器事实，别照别的机器的结论抄**）"
            % (os.environ.get("USERPROFILE") or "~"))
    for src, dst, base in pairs:
        say("   %s  ->  %s（%s）" % (src, dst, base))
        if not DRY:
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(src, dst, dirs_exist_ok=True)
    zc = WS / "产物库" / "文档" / "Agent记忆库"
    say("   Agent 记忆：正本＝`%s`（在工作空间内，裸拷已带走）%s" % (zc, "；存在" if zc.exists() else "；⚠ 不存在"))
    say("   ⚠ C 盘那份（`~/.zcode/cli/memories/projects/<项目键>/memory`）是**按项目路径派生**的联接，"
        "副本的项目键不同、无法在这里预先建；用 ZCode 打开副本后照 `.workbuddy\\zcode-backup\\README.md` 重建。")


def step_geo_marker(dest: Path, enabled: bool):
    p = dest / "临时文件" / "geo_disabled"
    if not enabled:
        say("⑥ GEO 守卫：**不写**标记（--geo-off 才写）。理由：认这个标记的 5 个 GEO 脚本属方案 M2、尚未落地——"
            "现在写它没有任何脚本会读，只会给人「GEO 已关」的错觉")
        return
    say("⑥ GEO 守卫：写 %s" % p)
    if not DRY:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("平行副本：GEO 链路停用（方案 M2 选项 A）。删掉本文件即恢复。\n", encoding="utf-8")
    say("   ⚠ 提醒：消费端（5 个 GEO 脚本认它并以退出码 6 停下）属 M2、**尚未落地** ⇒ 此刻这个标记**还不起作用**")


def rewrite_root_in_obj(v, src_str, dst_str, stat):
    if isinstance(v, str):
        for a, b in ((src_str, dst_str), (src_str.replace("\\", "/"), dst_str.replace("\\", "/")),
                     (src_str.replace("\\", "\\\\"), dst_str.replace("\\", "\\\\"))):
            if a in v:
                stat[0] += v.count(a)
                v = v.replace(a, b)
        return v
    if isinstance(v, list):
        return [rewrite_root_in_obj(x, src_str, dst_str, stat) for x in v]
    if isinstance(v, dict):
        return {k: rewrite_root_in_obj(x, src_str, dst_str, stat) for k, x in v.items()}
    return v


def step_hooks(dest: Path):
    cfg = dest / ".zcode" / "config.json"
    say("⑦ 按副本路径重写 %s 的钩子命令" % cfg)
    say("   ⚠ 漏了这一步的后果：副本里的**规则守卫静默失效**（比硬编码更糟，什么都不报）")
    say("   （0924：宿主 ZCode 已卸载，正本工作空间已没有 .zcode\\config.json ⇒ 本步当前必然跳过）")
    if DRY:
        src_cfg = WS / ".zcode" / "config.json"
        say("   （dry-run 不看副本、只看源侧有没有这份配置：%s %s）"
            % (src_cfg, "存在 → 副本里会被重写" if src_cfg.exists() else "**不存在** → 副本不会用 ZCode 钩子"))
        return
    if not cfg.exists():
        say("   副本里没有这个文件 —— 跳过（该副本不会用 ZCode 的钩子）")
        return
    raw = cfg.read_text(encoding="utf-8")
    try:
        obj = json.loads(raw)
    except Exception as e:
        raise RuntimeError("副本 .zcode/config.json 解析失败（%s）—— 不会盲改文本，停手" % e)
    stat = [0]
    obj = rewrite_root_in_obj(obj, str(WS), str(dest.resolve()), stat)
    out = json.dumps(obj, ensure_ascii=False, indent=2) + ("\n" if raw.endswith("\n") else "")
    cfg.write_text(out, encoding="utf-8")
    # 回读断言：改完不许再有任何一处指向老工作空间根
    back = json.loads(cfg.read_text(encoding="utf-8"))
    left = []
    def scan(v):
        if isinstance(v, str):
            if str(WS) in v or str(WS).replace("\\", "/") in v:
                left.append(v[:120])
        elif isinstance(v, list):
            for x in v: scan(x)
        elif isinstance(v, dict):
            for x in v.values(): scan(x)
    scan(back)
    if left:
        raise RuntimeError("重写后仍有 %d 处指向老工作空间：%s" % (len(left), left[:3]))
    if stat[0] == 0:
        say("   0 处需要改（副本配置里本来就没有老根的绝对路径）—— 请人工确认这是对的")
    else:
        say("   已重写 %d 处，回读断言：0 处仍指向 %s" % (stat[0], WS))


def step_report_tasks(dest: Path):
    say("⑧ 本机计划任务盘点（**只报告，不注册**）")
    try:
        r = sh(["schtasks", "/query", "/fo", "csv", "/nh"], check=False)
        lines = [l for l in (r.stdout or "").splitlines() if "WorkBuddy" in l]
    except Exception as e:
        say("   schtasks 查询失败（%s）—— 跳过" % e)
        return
    if not lines:
        say("   本机没有 `WorkBuddy*` 计划任务")
    for l in lines:
        say("   " + l.strip()[:160])
    say("   ⚠ 副本**默认不留常驻回收器**：两个回收器 + 两个页面（9876/10876）互相分不清。")
    say("      要测就在副本目录内注册自己的名字与端口：install_auth_autostart.ps1 -TaskName PublishHub-dev-10876 -Port 10876")
    say("      随即可 schtasks /change /tn \"\\PublishHub-dev-10876\" /disable；测完 -Remove。")


def step_verify(dest: Path):
    say("⑨ 副本内验收（cwd = 副本）")
    # 先回读第③步的产物：band 没落上＝副本在与老空间抢端口（test-ports 只验"自洽"，
    # 它按 config 里的 band 算基号，band 是 0 也照样 31/31 全绿），所以这条必须单独钉。
    cfg = dest / PIPE / "config.json"
    want = BAND if BAND is not None else 1000
    if cfg.exists():
        with open(cfg, encoding="utf-8") as f:
            got = json.load(f).get("portBand")
        if got != want:
            raise RuntimeError("副本 portBand=%s ≠ --band %d —— 副本会**静默与老空间抢端口**（症状＝浏览器起不来/"
                               "连上别人的实例）。手动补：runtime\\python\\python.exe -c \"import json;p=r'%s';"
                               "c=json.load(open(p,encoding='utf-8'));c['portBand']=%d;"
                               "json.dump(c,open(p,'w',encoding='utf-8'),ensure_ascii=False,indent=2)\""
                               % (got, want, cfg, want))
        say("   ✅ 副本 portBand 回读 = %s（与 --band 一致）" % got)
    node = dest / "runtime" / "node" / "node.exe"
    if DRY:
        say("   （dry-run 跳过）会在副本内跑：check_hardcoded_root.js（要求硬 0）、test-ports.js、test-site-ledger.js、selfcheck.js")
        return node
    if not node.exists():
        say("   ⚠ 副本里没有 runtime\\node\\node.exe —— 裸拷不完整，验收跳过")
        return node
    def run(rel, extra=None):
        return sh([str(node), str(dest / rel)] + (extra or []), cwd=dest, check=False)
    r = run("publish-pipeline/scripts/check_hardcoded_root.js")
    hard = ""
    for l in (r.stdout or "").splitlines():
        if "结果：硬" in l or "结果：" in l:
            hard = l.strip()
    if r.returncode == 0:
        say("   ✅ 可搬迁性门禁：%s" % (hard or "硬 0"))
    else:
        ng = [l.strip() for l in (r.stdout or "").splitlines() if "[NG]" in l][:3]
        say("   ❌ 可搬迁性门禁未过（退出码 %d）：%s" % (r.returncode, " | ".join(ng) or "见输出"))
        say("      最可能的原因：第 ⑦ 步的钩子重写没覆盖到，或副本里另有代码写着老工作空间根")
    for rel, name in (("publish-pipeline/scripts/test-ports.js", "端口"),
                      ("publish-pipeline/scripts/test-site-ledger.js", "去重账本")):
        rr = run(rel)
        tail = [l.strip() for l in (rr.stdout or "").splitlines() if "自测" in l or "全部通过" in l or "通过" in l][-1:]
        say("   %s %s回归：%s" % ("✅" if rr.returncode == 0 else "❌", name, tail[0] if tail else "退出码 %d" % rr.returncode))
    sr = run("runtime/selfcheck.js")
    so = (sr.stdout or "")
    m = [l.strip() for l in so.splitlines() if "汇总:" in l]
    say("   ℹ selfcheck（**只报告，不判负**）：%s" % (m[-1] if m else "退出码 %d" % sr.returncode))
    for l in so.splitlines():
        if "[!!]" in l or "[FAIL]" in l:
            say("      " + l.strip()[:150])
    say("   （副本有已知差异属预期：OS 侧 9876 计划任务指向的是老空间、band 让端口与老空间错开——两者都不是缺陷）")
    return node


def main():
    global DRY
    ap = argparse.ArgumentParser(description="平行开发副本生成器（M3）")
    ap.add_argument("--dest", required=True, help="副本目标目录（绝对路径）")
    ap.add_argument("--band", type=int, default=1000, help="端口 band（默认 1000；0=不隔离，会与老空间抢端口）")
    ap.add_argument("--dry-run", action="store_true", help="只打印计划，不动任何文件")
    ap.add_argument("--force", action="store_true", help="目标目录已存在且非空时也继续")
    ap.add_argument("--geo-off", action="store_true", help="在副本里写 GEO 停用标记（M2 尚未落地，默认不写）")
    ap.add_argument("--reset-ledgers", action="store_true",
                    help="连累积账本一起清（example_b-batch-ledger / daily-run-log / skip-days / website_progress）"
                         "—— 这是方案 M3 第 2 步的字面行为，但副本会因此重发已交付批次，默认不做")
    a = ap.parse_args()
    DRY = a.dry_run
    global BAND          # 第①步（中止兜底）与第⑨步（回读断言）都要知道本次要求的 band
    BAND = a.band
    if a.band < 0:
        raise SystemExit("❌ --band 必须是非负整数")

    dest = Path(a.dest).expanduser()
    t0 = time.time()
    print("=" * 78)
    print("平行开发副本生成器：%s  ->  %s   band=%d%s" % (WS, dest, a.band, "   [dry-run]" if DRY else ""))
    print("=" * 78)
    step_guard(dest, a.force)
    step_copy(dest)
    step_reset(dest, a.reset_ledgers)
    step_band(dest, a.band)
    step_junction(dest)
    step_memory(dest)
    step_geo_marker(dest, a.geo_off)
    step_hooks(dest)
    step_report_tasks(dest)
    step_verify(dest)
    print("-" * 78)
    if DRY:
        print("dry-run 结束（未改动任何文件）。去掉 --dry-run 才是真拷。")
    else:
        print("完成（%.1f 秒）。副本 = %s" % (time.time() - t0, dest))
        print("下一步：在副本里确认无误后，可 cd 副本 → runtime\\node\\node.exe runtime\\selfcheck.js；")
        print("        要用 ZCode 打开副本时，照 `.workbuddy\\zcode-backup\\README.md` 重建记忆联接。")


if __name__ == "__main__":
    main()
