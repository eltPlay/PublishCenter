# -*- coding: utf-8 -*-
"""Qoder 本地自动化「僵尸运行标记」对账闸（1014 立）。

症状（1013/1014 实测）：一次自动化跑完并记了业务台账，但运行日志的回写丢了 ⇒
`scheduled_tasks.running_at` 永远挂着上一次的开始时间。调度器「同一任务只允许一个在跑」
的判据就读这一个值 ⇒ 次日到点只建一行 pending、**不派发**，并把 next_run 推到后天。
界面表现＝昨天那条一直「运行中」、今天这条一直「等待中」，**全程无任何告警**。

判据（阈值都是相对值，理由写在常量旁）：
  R1 僵尸运行标记  task.running_at 距今 > STALE_RUN_MAX_MIN
  R2 僵尸运行日志  run_log.status='running' 且 started_at 距今 > STALE_RUN_MAX_MIN
  R3 卡住的排队    run_log.status='pending' 且 started_at 距今 > STALE_PENDING_MAX_MIN
  R4 状态自相矛盾  run_log='running' 但 task.running_at 为空（或反之）——两边有一处没回写
  R5 到点没推进    enabled 任务的 next_run_at 已过期 > OVERDUE_MAX_MIN
  R6 双开         同一 enabled 任务有 >=2 条未结束日志行（手动重复触发会叠成同一天双跑）

用法：
  runtime\\python\\python.exe publish-pipeline\\scripts\\check_stale_automation_run.py
  ... --selftest          用临时夹具逐条证明 R1~R6 都能红（不碰真库）
  ... --db <路径>         指定库（默认经 publish-pipeline/scripts/qoder_db.py 判定：1110 起 Qoder CN 优先、回退国际版）
  ... --now <毫秒>        固定「现在」，供夹具复现
退出码：0=干净 / 1=有发现（逐条打印）/ 2=读不到库或表（**fail-closed，不算通过**）
"""
import argparse
import datetime
import os
import sqlite3
import sys
import tempfile

STALE_RUN_MAX_MIN = 240      # 正文自订目标「单轮 ≤3 小时」，超 4 小时必是没回写，不是真在跑
STALE_PENDING_MAX_MIN = 15   # 实测派发抖动只有 11~21 秒，15 分钟仍 pending＝没被排空
OVERDUE_MAX_MIN = 30         # cron 到点后应在分钟级建行并派发
MINUTE_MS = 60 * 1000

TASK_COLS = "task_id, name, enabled, running_at, next_run_at"
RUN_COLS = "run_log_id, task_id, status, started_at"

DDL = """
create table scheduled_tasks(
  task_id text primary key, name text, enabled int,
  running_at int, next_run_at int, deleted_at int);
create table scheduled_task_run_logs(
  run_log_id text primary key, task_id text, status text,
  started_at int, finished_at int);
"""


def default_db():
    env = os.environ.get("QODER_DB")
    if env:
        return env
    # 1110 起宿主＝Qoder CN：落点唯一判定在 qoder_db.py（CN 优先、回退国际版），别在这里写死目录名
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import qoder_db
    return qoder_db.find_db()


def _rows(con, sql, args=()):
    return con.execute(sql, args).fetchall()


def inspect(db, now):
    """返回 (findings, stats)。findings＝[(规则号, 人话描述)]；读不到库由调用方抛异常。"""
    con = sqlite3.connect("file:" + db.replace("\\", "/") + "?mode=ro", uri=True, timeout=5)
    try:
        names = {r[0] for r in _rows(con, "select name from sqlite_master where type='table'")}
        for need in ("scheduled_tasks", "scheduled_task_run_logs"):
            if need not in names:
                raise RuntimeError("库里没有表 %s（Qoder 版本变了？判据要跟着改）" % need)

        tasks = {r["task_id"]: r for r in _dictrows(
            con, "select %s from scheduled_tasks where deleted_at is null" % TASK_COLS)}
        open_runs = _dictrows(
            con, "select %s from scheduled_task_run_logs where status in ('running','pending')" % RUN_COLS)

        findings = []
        for t in tasks.values():
            if not t["enabled"]:
                continue
            label = "%s(%s)" % (t["name"] or "?", t["task_id"][:8])
            if t["running_at"] and now - t["running_at"] > STALE_RUN_MAX_MIN * MINUTE_MS:
                findings.append(("R1", "%s 的 running_at 挂在 %s，已 %d 分钟"
                                 % (label, _fmt(t["running_at"]), (now - t["running_at"]) // MINUTE_MS)))
            if t["next_run_at"] and now - t["next_run_at"] > OVERDUE_MAX_MIN * MINUTE_MS:
                findings.append(("R5", "%s 的 next_run_at 已过 %d 分钟仍未推进"
                                 % (label, (now - t["next_run_at"]) // MINUTE_MS)))

        # R4 的第二条腿只看进调度的任务：停用任务的 running_at 残留由 R1/R5 的 enabled 闸一并放过
        running_task_ids = {tid for tid, t in tasks.items()
                            if t["running_at"] and t["enabled"]}
        for r in open_runs:
            age = (now - r["started_at"]) // MINUTE_MS if r["started_at"] else -1
            t = tasks.get(r["task_id"])
            label = "%s(%s) run=%s" % ((t["name"] if t else "?") or "?",
                                       (r["task_id"] or "?")[:8], r["run_log_id"][:8])
            if r["status"] == "running":
                if age > STALE_RUN_MAX_MIN:
                    findings.append(("R2", "%s 的运行日志行挂着 running 已 %d 分钟" % (label, age)))
                if t is not None and not t["running_at"]:
                    findings.append(("R4", "%s 运行日志是 running 但任务已无 running_at（两边有一处没回写）" % label))
            elif r["status"] == "pending" and age > STALE_PENDING_MAX_MIN:
                findings.append(("R3", "%s 的运行日志 pending 已 %d 分钟没被排空" % (label, age)))

        for tid in running_task_ids:
            if not any(r["task_id"] == tid and r["status"] == "running" for r in open_runs):
                findings.append(("R4", "%s(%s) 有 running_at 却没有对应的 running 日志行"
                                 % ((tasks[tid]["name"] or "?"), tid[:8])))

        # R6：R1~R5 都只看单行状态，看不见「两条未结束行并存」——10-14 手动重复触发就是这个形状
        for tid, rs in _by_task(open_runs).items():
            t = tasks.get(tid)
            if t is None or not t["enabled"] or len(rs) < 2:
                continue
            findings.append(("R6", "%s 同时有 %d 条未结束运行日志（%s）——手动重复触发会叠成同一天双跑"
                             % ("%s(%s)" % (t["name"] or "?", tid[:8]), len(rs),
                                "/".join(sorted(x["status"] for x in rs)))))

        stats = {"tasks": len(tasks), "open_runs": len(open_runs)}
        return findings, stats
    finally:
        con.close()


def _by_task(rows):
    grouped = {}
    for r in rows:
        grouped.setdefault(r["task_id"], []).append(r)
    return grouped


def _dictrows(con, sql, args=()):
    cur = con.execute(sql, args)
    cols = [d[0] for d in cur.description]
    return [dict(zip(cols, row)) for row in cur.fetchall()]


def _fmt(ms):
    tz = datetime.timezone(datetime.timedelta(hours=8))
    return datetime.datetime.fromtimestamp(ms / 1000, tz).strftime("%Y-%m-%d %H:%M")


# ---------------- selftest：用假库证明每条判据都能红 ----------------

def _fixture(rows_tasks, rows_logs):
    fd, path = tempfile.mkstemp(prefix="qoder_zombie_fixture_", suffix=".sqlite")
    os.close(fd)
    con = sqlite3.connect(path)
    with con:
        con.executescript(DDL)
        for t in rows_tasks:
            con.execute("insert into scheduled_tasks values (?,?,?,?,?,null)", t)
        for r in rows_logs:
            con.execute("insert into scheduled_task_run_logs values (?,?,?,?,null)", r)
    con.close()
    return path


def selftest(now):
    T = "task-aaaa-1111"
    FRESH, ZOMBIE = 5 * MINUTE_MS, 27 * 60 * MINUTE_MS
    FUTURE = 20 * 60 * MINUTE_MS
    # 日志行元组顺序必须和 DDL 列序一致：(run_log_id, task_id, status, started_at)
    cases = [
        ("干净基线（不该红）",
         [(T, "每日发布", 1, now - FRESH, now + FUTURE)],
         [("run-1", T, "running", now - FRESH)],
         set()),
        ("R1+R2 僵尸运行（1013 实际形状）",
         [(T, "每日发布", 1, now - ZOMBIE, now + FUTURE)],
         [("run-1", T, "running", now - ZOMBIE)],
         {"R1", "R2"}),
        ("R2+R4 日志仍挂 running 但标记已被人工清",
         [(T, "每日发布", 1, None, now + FUTURE)],
         [("run-1", T, "running", now - ZOMBIE)],
         {"R2", "R4"}),
        ("R3 卡住的 pending",
         [(T, "每日发布", 1, None, now + FUTURE)],
         [("run-1", T, "pending", now - 40 * MINUTE_MS)],
         {"R3"}),
        ("R4 日志 running 但任务无标记（新鲜）",
         [(T, "每日发布", 1, None, now + FUTURE)],
         [("run-1", T, "running", now - FRESH)],
         {"R4"}),
        ("R4 任务有标记但无日志行（新鲜）",
         [(T, "每日发布", 1, now - FRESH, now + FUTURE)],
         [],
         {"R4"}),
        ("R5 到点没推进",
         [(T, "每日发布", 1, None, now - 90 * MINUTE_MS)],
         [],
         {"R5"}),
        ("R6 双开：running + pending 并存（10-14 手动重复触发形状）",
         [(T, "每日发布", 1, now - FRESH, now + FUTURE)],
         [("run-1", T, "running", now - FRESH), ("run-2", T, "pending", now - 2 * MINUTE_MS)],
         {"R6"}),
        ("R6 只有一条未结束行时不该红",
         [(T, "每日发布", 1, now - FRESH, now + FUTURE)],
         [("run-1", T, "running", now - FRESH)],
         set()),
        ("停用任务一律放过（不进调度，残留不算病）",
         [(T, "每日发布", 0, now - ZOMBIE, now - 90 * MINUTE_MS)],
         [],
         set()),
    ]
    passed = failed = 0
    out = []
    for name, tasks, logs, expect in cases:
        p = _fixture(tasks, logs)
        try:
            got, _ = inspect(p, now)
            hit = {rule for rule, _ in got}
            ok = hit == expect
        except Exception as e:  # 夹具本身坏了
            ok, hit = False, {"异常:" + str(e)[:60]}
        finally:
            os.remove(p)
        passed += 1 if ok else 0
        failed += 0 if ok else 1
        out.append("%s %-34s 期望=%s 实得=%s"
                   % ("[OK]" if ok else "[RED]", name, sorted(expect) or "无", sorted(hit) or "无"))

    # 反向：读不到库必须退 2（fail-closed），不许被当成「没问题」
    try:
        inspect(os.path.join(tempfile.gettempdir(), "qoder_no_such_db_9f3a.sqlite"), now)
        rc_ok = False
        err = "缺库却没抛异常＝会被当成全绿"
    except Exception as e:
        rc_ok, err = True, str(e)[:40]
    out.append("%s %-34s %s" % ("[OK]" if rc_ok else "[RED]", "缺库 fail-closed", err))
    failed += 0 if rc_ok else 1
    passed += 1 if rc_ok else 0

    out.append("selftest 汇总：通过 %d / 失败 %d" % (passed, failed))
    return ("\n".join(out) + "\n"), (0 if failed == 0 else 1)


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=None)
    ap.add_argument("--now", type=int, default=None)
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    now = a.now if a.now else int(datetime.datetime.now().timestamp() * 1000)

    if a.selftest:
        txt, rc = selftest(now)
        sys.stdout.write(txt)
        return rc

    db = a.db or default_db()
    if not db or not os.path.isfile(db):
        sys.stdout.write("结果：读不到 Qoder 自动化库（CN 与国际版两个落点都查过；不算通过）\n  路径=%s\n" % db)
        return 2
    try:
        findings, stats = inspect(db, now)
    except Exception as e:
        sys.stdout.write("结果：读库失败（不算通过）\n  %s\n  库=%s\n" % (e, db))
        return 2

    for rule, msg in findings:
        sys.stdout.write("  [%s] %s\n" % (rule, msg))
    sys.stdout.write("结果：僵尸运行 %d / 卡住pending %d / 状态矛盾 %d / 过期未派发 %d / 双开 %d"
                     "（在库任务 %d，未结束日志行 %d）\n"
                     % (sum(1 for r, _ in findings if r in ("R1", "R2")),
                        sum(1 for r, _ in findings if r == "R3"),
                        sum(1 for r, _ in findings if r == "R4"),
                        sum(1 for r, _ in findings if r == "R5"),
                        sum(1 for r, _ in findings if r == "R6"),
                        stats["tasks"], stats["open_runs"]))
    if findings:
        sys.stdout.write("  库=%s\n  修＝先确认那一轮真没在跑（看会话最后活动时间与业务台账），"
                         "再清 running_at 并把僵尸日志行判 cancelled；"
                         "取证与手法见 规范/发布管线运维.md「Qoder 自动化僵尸运行标记」\n" % db)
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
