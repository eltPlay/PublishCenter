# -*- coding: utf-8 -*-
"""Qoder 定时任务库的唯一落点判定（1110 立）。

背景：1110 起承接两班（00:00 瘦身 5138ac9d / 06:00 创作发布 f44df44e）的宿主
从 Qoder 国际版换成 **Qoder CN**，任务库从
`%APPDATA%\\com.qoder.app.stable\\main.sqlite` 搬到
`%APPDATA%\\com.qodercn.app.stable\\main.sqlite`（表结构 0.5.7 与 0.5.6 逐字一致）。
核验脚本一律经这里找库，**别再各自写死目录名**——写死哪边，换边那天那条门禁就静默空转
（0924「镜像位写死 .qoder」同款教训，判据见 规范/发布管线运维.md「Qoder 本地自动化承接 06:00 发布」条）。

优先级：CN 库存在且读得出 scheduled_tasks 表 → 用 CN；否则回退国际版；都没有 → None。
CLI：`python qoder_db.py` 打印现行库路径；找不到退 2（fail-closed，不许静默当“没有任务”）。
"""
import os
import sqlite3
import sys

CN_DIR = "com.qodercn.app.stable"
INTL_DIR = "com.qoder.app.stable"


def candidates(base=None):
    base = base or os.environ.get("APPDATA") or os.path.expanduser("~/.config")
    return [os.path.join(base, d, "main.sqlite") for d in (CN_DIR, INTL_DIR)]


def usable(path):
    """存在 + 读得出 scheduled_tasks 表才算数（空库/半初始化不算宿主）。"""
    if not os.path.isfile(path):
        return False
    try:
        con = sqlite3.connect("file:" + path.replace("\\", "/") + "?mode=ro", uri=True, timeout=5)
        try:
            return con.execute(
                "select 1 from sqlite_master where type='table' and name='scheduled_tasks'"
            ).fetchone() is not None
        finally:
            con.close()
    except sqlite3.Error:
        return False


def find_db():
    for p in candidates():
        if usable(p):
            return p
    return None


if __name__ == "__main__":
    db = find_db()
    if db is None:
        sys.stderr.write("*** 两个落点都没有可读的 Qoder 任务库（com.qodercn.app.stable / com.qoder.app.stable）\n")
        sys.exit(2)
    print(db)
