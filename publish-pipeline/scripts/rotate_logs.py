#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""rotate_logs.py — 业务日志与临时文件的轮转归档（1202 立，1207 扩到临时文件；默认 dry-run）

范围（只碰业务日志与一次性临时文件，不碰浏览器 profile / auth-state / auto-gate / 代码）：
  A. 日志：临时文件/*.log（仅顶层）、publish-pipeline/out/**/*.log、根目录 *.log
  B. 临时文件：临时文件/**（所有类型，递归），排除 临时文件/agents_sections_backup/

规则（**只移动、不删除**）：
  · 日志按 --older-than-days（默认 14 天）；临时文件按 --temp-days（默认 90 天，0=关闭）
  · 24 小时内活跃文件不动（避免动到正在写的文件）
  · 日志 → _archive/logs/<YYYY-MM>/<相对工作空间路径>，保留目录结构
  · 临时文件 → _archive/temp/<YYYY-MM>/<相对临时文件路径>，保留目录结构
  · 移动后逐字节校验（size + SHA-256）；文本类文件额外生成 .gz 压缩件并解压回验哈希；
    原文件保留在归档位（不删除），确认后再人工清理
  · 单轮最多移动 --max-move 个（默认 2000），防止首次运行一次性搬空、便于分批核对
  · profile / Default / Network / auth-state / node_modules / _archive / runtime / chrome-win64 全部排除

用法：
  runtime\\python\\python.exe publish-pipeline\\scripts\\rotate_logs.py            # dry-run，看候选
  runtime\\python\\python.exe publish-pipeline\\scripts\\rotate_logs.py --apply    # 执行（日志14天 + 临时文件90天）
  ... --older-than-days 30 --temp-days 180 --max-move 500
  ... --no-compress        # 只移动，不做 .gz
  ... --temp-days 0        # 只轮转日志，不动临时文件
"""
import argparse
import gzip
import hashlib
import os
import shutil
import sys
import time
from collections import Counter
from datetime import datetime
from pathlib import Path

WS = Path(__file__).resolve().parents[2]
LOG_ARCHIVE = WS / "_archive" / "logs"
TEMP_ARCHIVE = WS / "_archive" / "temp"
EXCLUDE_PARTS = {
    "profiles", "Default", "Network", "auth-state", "node_modules",
    "_archive", "runtime", "chrome-win64", ".git", "auto-gate",
}
TEMP_EXCLUDE_DIRS = {"agents_sections_backup"}
TEXT_SUFFIX = {
    ".log", ".txt", ".json", ".jsonl", ".md", ".csv", ".tsv", ".js", ".mjs",
    ".cjs", ".py", ".ps1", ".ts", ".html", ".htm", ".xml", ".yaml", ".yml",
    ".sh", ".bat", ".cmd", ".ini", ".cfg", ".conf", ".sql",
}
TARGETS = [
    (WS / "临时文件", False),
    (WS / "publish-pipeline" / "out", True),
    (WS, False),
]


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def is_business_log(p: Path) -> bool:
    if p.suffix.lower() != ".log":
        return False
    try:
        rel = p.relative_to(WS)
    except ValueError:
        return False
    parts = set(rel.parts)
    if parts & EXCLUDE_PARTS:
        return False
    rel_s = rel.as_posix()
    if rel_s.startswith("临时文件/"):
        return rel.parts[1] == p.name  # 顶层
    if rel_s.startswith("publish-pipeline/out/"):
        return True
    if len(rel.parts) == 1:
        return True
    return False


def collect_logs(older_days: int, keep_hours: int):
    cutoff = time.time() - older_days * 86400
    active_cutoff = time.time() - keep_hours * 3600
    cand, skipped = [], Counter()
    seen = set()
    for root, recursive in TARGETS:
        if not root.exists():
            continue
        it = root.rglob("*.log") if recursive else root.glob("*.log")
        for p in it:
            if not p.is_file():
                continue
            try:
                rp = p.relative_to(WS)
            except ValueError:
                continue
            if rp in seen or not is_business_log(p):
                continue
            seen.add(rp)
            st = p.stat()
            if st.st_mtime > active_cutoff:
                skipped["日志24h内活跃"] += 1
                continue
            if st.st_mtime > cutoff:
                skipped[f"日志{older_days}天内"] += 1
                continue
            cand.append(("log", p))
    return cand, skipped


def collect_temp(days: int, keep_hours: int):
    cutoff = time.time() - days * 86400
    active_cutoff = time.time() - keep_hours * 3600
    cand, skipped = [], Counter()
    root = WS / "临时文件"
    if days <= 0 or not root.exists():
        return cand, skipped
    # 只扫顶层文件（口径＝架构建议里的「临时文件/*」）：不递归进 kimi-profile 等工具运行目录，
    # 避免把仍在使用的 profile/缓存当一次性产物搬走。
    for p in root.glob("*"):
        if not p.is_file():
            continue
        try:
            rel = p.relative_to(root)
        except ValueError:
            continue
        if set(rel.parts) & TEMP_EXCLUDE_DIRS:
            continue
        st = p.stat()
        if st.st_mtime > active_cutoff:
            skipped["临时24h内活跃"] += 1
            continue
        if st.st_mtime > cutoff:
            skipped[f"临时{days}天内"] += 1
            continue
        cand.append(("temp", p))
    return cand, skipped


def log_dest(p: Path) -> Path:
    st = datetime.fromtimestamp(p.stat().st_mtime)
    return LOG_ARCHIVE / st.strftime("%Y-%m") / p.relative_to(WS)


def temp_dest(p: Path) -> Path:
    st = datetime.fromtimestamp(p.stat().st_mtime)
    return TEMP_ARCHIVE / st.strftime("%Y-%m") / p.relative_to(WS / "临时文件")


def process_one(p: Path, dst: Path, compress: bool, failures: list):
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists():
        dst = dst.with_name(dst.name + f".dup-{int(time.time())}")
    size = p.stat().st_size
    digest = sha256_file(p)
    try:
        shutil.move(str(p), str(dst))
    except Exception as e:
        failures.append(f"move {p}: {e}")
        return None, False
    if not dst.exists() or p.exists():
        failures.append(f"verify move {p} -> {dst}")
        return None, False
    if dst.stat().st_size != size or sha256_file(dst) != digest:
        failures.append(f"verify hash {dst}")
        return None, False
    gz_ok = False
    if compress and dst.suffix.lower() in TEXT_SUFFIX:
        gz = dst.with_name(dst.name + ".gz")
        try:
            with dst.open("rb") as src, gzip.GzipFile(filename=str(gz), mode="wb",
                                                       mtime=int(dst.stat().st_mtime)) as out:
                shutil.copyfileobj(src, out)
            h = hashlib.sha256()
            with gzip.open(gz, "rb") as f:
                for chunk in iter(lambda: f.read(1024 * 1024), b""):
                    h.update(chunk)
            if h.hexdigest() != digest:
                failures.append(f"verify gzip {gz}")
            else:
                gz_ok = True
        except Exception as e:
            failures.append(f"gzip {dst}: {e}")
    return size, gz_ok


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true", help="执行移动（默认 dry-run）")
    ap.add_argument("--older-than-days", type=int, default=14, help="日志保留天数")
    ap.add_argument("--temp-days", type=int, default=90, help="临时文件保留天数（0=不动临时文件）")
    ap.add_argument("--keep-hours", type=int, default=24, help="N 小时内活跃的文件不动")
    ap.add_argument("--max-move", type=int, default=2000, help="单轮最多移动个数")
    ap.add_argument("--no-compress", action="store_true", help="只移动，不做 .gz")
    args = ap.parse_args()

    logs, sk1 = collect_logs(args.older_than_days, args.keep_hours)
    temps, sk2 = collect_temp(args.temp_days, args.keep_hours)
    cand = logs + temps
    cand.sort(key=lambda x: x[1].stat().st_mtime)
    total = sum(p.stat().st_size for _, p in cand)
    print(f"[rotate] dry-run={not args.apply} 候选={len(cand)} 个，共 {total} 字节（{total/1024/1024:.2f} MB）")
    print(f"[rotate] 日志候选={len(logs)}（>{args.older_than_days}天）；临时文件候选={len(temps)}（>{args.temp_days}天）")
    print(f"[rotate] 跳过：{dict(sk1)} + {dict(sk2)}")
    for kind, p in cand[:15]:
        st = p.stat()
        print(f"  - [{kind}] {p.relative_to(WS)}  {st.st_size} B  {datetime.fromtimestamp(st.st_mtime):%Y-%m-%d}")
    if len(cand) > 15:
        print(f"  ... 其余 {len(cand) - 15} 个")
    if not args.apply:
        print("[rotate] 未移动任何文件。确认后加 --apply。")
        return 0

    moved = moved_bytes = gz_count = 0
    failures = []
    for kind, p in cand:
        if moved >= args.max_move:
            print(f"[rotate] 已达 --max-move={args.max_move}，本轮停止；剩余候选下一轮继续。")
            break
        dst = log_dest(p) if kind == "log" else temp_dest(p)
        n, gz_ok = process_one(p, dst, not args.no_compress, failures)
        if n is None:
            continue
        moved += 1
        moved_bytes += n
        if gz_ok:
            gz_count += 1
    print(f"[rotate] 已移动 {moved} 个 / {moved_bytes} 字节；压缩并校验 {gz_count} 个；失败 {len(failures)}")
    for f in failures[:20]:
        print("  [FAIL] " + f)
    print("[rotate] 原文件保留在归档位；压缩件为附加备份，确认后再人工清理。")
    try:  # 每轮留一行清单，定时任务静默运行时也能事后追溯
        LOG_ARCHIVE.mkdir(parents=True, exist_ok=True)
        man = LOG_ARCHIVE / f"rotate-manifest-{datetime.now():%Y%m%d}.txt"
        with man.open("a", encoding="utf-8") as f:
            f.write(f"[{datetime.now():%Y-%m-%d %H:%M:%S}] moved={moved} bytes={moved_bytes} "
                    f"gz={gz_count} fail={len(failures)}\n")
    except Exception:
        pass
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
