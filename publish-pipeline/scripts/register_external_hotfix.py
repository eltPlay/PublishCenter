#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# register_external_hotfix.py —— 外部机手工 hotfix 的登记器（1105 三层防线之登记制）。
#
# 为什么：apply_update_package.py 本就有「hotfix 覆盖优先」保护（_hotfix_overlay），但它只认
# _geo-hotfix/state.json（pull_geo_hotfix.ps1 写的 GEO 通道）。1104 夜间的 failover 直推是 meshc
# 手工上传、没走任何通道、没写登记 → 保护看不见它 → 11-04 旧更新包应用时把它冲掉，
# 11-05 凌晨整班 7 小时空转。**任何手工直推外部机的文件，推完必须跑本脚本登记**——
# 登记后：目标机文件 hash 与登记一致且登记晚于包打包时间 → apply 自动跳过该文件（不覆盖）；
# 包更新（打包时间晚于登记）→ 包赢（hotfix 内容应已入库随包走）。
#
# 用法（在外部机上跑；工作空间相对路径或绝对路径都行）：
#   runtime\python\python.exe publish-pipeline\scripts\register_external_hotfix.py ^
#     publish-pipeline/scripts/sq_daily_run.js publish-pipeline/lib/sq-model-failover.js
#   …取消登记：加 --remove；查看登记：--list
import argparse
import datetime
import hashlib
import json
import os
import sys

STATE_REL = os.path.join('_hotfix', 'state.json')

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass


def workspace_root():
    # 本脚本住在 <工作空间>/publish-pipeline/scripts/，上两级才是根。
    # 旧实现取上一级直接得到 publish-pipeline/，登记的键因此丢了前缀
    # （scripts/x.js 而不是 publish-pipeline/scripts/x.js）——apply 侧按键拼绝对路径时会
    # 指到 <根>/scripts/x.js，保护看似生效实际落空。这里改成向上找含 publish-pipeline 的目录。
    here = os.path.dirname(os.path.abspath(__file__))
    d = here
    for _ in range(4):
        if os.path.isdir(os.path.join(d, 'publish-pipeline')):
            return d
        d = os.path.dirname(d)
    return os.path.dirname(os.path.dirname(here))


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def load_state(ws):
    p = os.path.join(ws, STATE_REL)
    if not os.path.isfile(p):
        return {}
    try:
        with open(p, encoding='utf-8-sig') as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(ws, data):
    p = os.path.join(ws, STATE_REL)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    fd, tmp = tempfile_name(p)
    with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
        f.write('\n')
    # 1105：Windows 上 state.json 常被杀毒/索引瞬时持有（WinError 32），rename 退避重试——
    # 与 lib/atomic-write.js 的 rename 重试同一类病。
    import time
    for attempt in range(5):
        try:
            os.replace(tmp, p)
            return
        except OSError:
            if attempt == 4:
                raise
            time.sleep(1.0 + attempt)


def tempfile_name(path):
    import tempfile
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path),
                               prefix='.' + os.path.basename(path) + '.', suffix='.tmp')
    return fd, tmp


def to_rel(ws, path):
    # 相对路径按「工作空间根」解析，不按当前目录——远程 shell 的 CWD 常在
    # C:\Program Files\Mesh Agent，按 CWD 解析会把工作空间内路径判成"不在工作空间内"。
    p = os.path.expanduser(path)
    if not os.path.isabs(p):
        p = os.path.join(ws, p)
    abs_p = os.path.abspath(p)
    try:
        return os.path.relpath(abs_p, ws).replace(os.sep, '/')
    except ValueError:
        raise SystemExit('路径不在工作空间内: %s' % path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('files', nargs='*', help='要登记/取消的工作空间相对或绝对路径')
    ap.add_argument('--remove', action='store_true', help='取消这些路径的登记')
    ap.add_argument('--list', action='store_true', help='打印当前登记清单')
    a = ap.parse_args()
    ws = workspace_root()

    if a.list:
        data = load_state(ws)
        files = data.get('files') or {}
        print('builtAt=' + str(data.get('builtAt') or '-'))
        for rel, rec in sorted(files.items()):
            sha = (rec or {}).get('sha256') if isinstance(rec, dict) else rec
            print('%s  sha256=%s' % (rel, str(sha)[:12]))
        return

    if not a.files:
        ap.print_help()
        raise SystemExit(2)

    data = load_state(ws)
    files = dict(data.get('files') or {})

    if a.remove:
        missed = []
        for p in a.files:
            rel = to_rel(ws, p)
            if rel in files:
                del files[rel]
                print('REMOVED ' + rel)
            else:
                missed.append(rel)
        if missed:
            print('NOT_REGISTERED: ' + ', '.join(missed))
    else:
        for p in a.files:
            rel = to_rel(ws, p)
            abs_p = os.path.join(ws, rel.replace('/', os.sep))
            if not os.path.isfile(abs_p):
                raise SystemExit('文件不存在: %s' % abs_p)
            files[rel] = {'sha256': sha256_file(abs_p), 'size': os.path.getsize(abs_p)}
            print('REGISTERED %s sha256=%s' % (rel, files[rel]['sha256'][:12]))

    data['files'] = files
    data['builtAt'] = datetime.datetime.now().astimezone().isoformat(timespec='seconds')
    save_state(ws, data)
    print('STATE=' + os.path.join(ws, STATE_REL))


main()
