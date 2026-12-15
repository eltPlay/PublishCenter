# -*- coding: utf-8 -*-
"""核对某企业当前授权实况：auth-state 状态 × profile 目录是否在。

用法：
    runtime\\python\\python.exe publish-pipeline\\scripts\\check-enterprise-auth.py <企业名>
    runtime\\python\\python.exe publish-pipeline\\scripts\\check-enterprise-auth.py            # 列出所有企业

判据（AGENTS.md「示例企业A部分平台是个人账号授权测试」条）：
  status=unauthorized 且 无 profile 目录  → 用户主动「取消授权」的结果（走 /revoke，不可逆），
                                            属预期，不必排查
  status=unauthorized 但 有 profile 目录  → 登录态失效，需重新登录授权
  status=authorized   但 无 profile 目录  → 状态与实况不一致，值得看一眼
Cookie 计数会随取消/重新授权变动，**不要拿它当异常判据**——只认这里的两个来源。
"""
import io
import json
import os
import sys

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

WS = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
STATE_DIR = os.path.join(WS, "publish-pipeline", "auth-manager", "auth-state")
PROFILES = os.path.join(WS, "publish-pipeline", "profiles")


def load(name):
    path = os.path.join(STATE_DIR, name + ".json")
    with io.open(path, encoding="utf-8") as f:
        return json.load(f)


def report(ent):
    try:
        state = load(ent)
    except (OSError, ValueError) as e:
        print("  ⛔ 读不到 auth-state: %s" % e)
        return 1
    pdir = os.path.join(PROFILES, ent)
    profs = set(os.listdir(pdir)) if os.path.isdir(pdir) else set()

    canceled, expired, mismatch, ok = [], [], [], []
    for k, v in sorted(state.items()):
        st, has = v.get("status"), k in profs
        if st == "unauthorized" and not has:
            canceled.append(k)
        elif st == "unauthorized" and has:
            expired.append((k, (v.get("err") or "登录态失效")))
        elif st == "authorized" and not has:
            mismatch.append(k)
        else:
            ok.append(k)

    print("=== %s ===" % ent)
    print("  已授权且目录在（%d）：%s" % (len(ok), ", ".join(ok) or "无"))
    print("  已取消授权·无目录（%d，用户主动取消，不必排查）：%s" % (len(canceled), ", ".join(canceled) or "无"))
    if expired:
        print("  ⚠ 需重新授权（有目录但登录态失效）（%d）：" % len(expired))
        for k, err in expired:
            print("      %-12s %s" % (k, err))
    if mismatch:
        print("  ⚠ 状态说已授权但没有目录（%d）：%s —— 与实况不一致，值得看一眼"
              % (len(mismatch), ", ".join(mismatch)))
    extra = sorted(profs - set(state))
    if extra:
        print("  目录在但不在 auth-state（%d）：%s —— 通常是别家流程的 profile，别当野目录删"
              % (len(extra), ", ".join(extra)))
    return 0


def main():
    if len(sys.argv) > 1:
        return report(sys.argv[1])
    ents = []
    if os.path.isdir(PROFILES):
        ents = sorted(d for d in os.listdir(PROFILES) if os.path.isdir(os.path.join(PROFILES, d)))
    if not ents:
        print("没有企业 profile 目录")
        return 1
    rc = 0
    for ent in ents:
        rc |= report(ent)
        print("")
    return rc


if __name__ == "__main__":
    sys.exit(main())
