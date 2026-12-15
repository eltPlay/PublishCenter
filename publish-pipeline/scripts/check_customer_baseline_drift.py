# -*- coding: utf-8 -*-
"""
check_customer_baseline_drift.py —— 客户机基线漂移体检（1109 立，1109 事故产物）

为什么要有（1109 实测）：
  示例企业D客户机 09:32 应用更新包，把本机两处代码修复回退（`ld_gate.js` 的「零凭证不放行」、
  `ld_topic_plan.py` 的「1105 死锁修复」），10:29 靠客户机自己从 git HEAD 恢复。
  根因不是 apply 笨，是**方向**：更新包与热修都是「公司机 → 客户机」单向；客户机排障时就地改的
  代码，虽然提交进了客户机 git、也随 last.bundle 上行到公司机裸仓，却**没人回流公司机工作树**。
  公司机工作树是旧版 ⇒ `make_update_package.py` 与 rules 车道打出来的都是旧版
  ⇒ 每次 apply 都回退一次，且回退后还能"看起来正常"（客户机自己能恢复）。
  1031 的「apply 后重拉热修」与 1105 的 keep-overlay 都挡不住它：那两道只保护「经热修车道下发、
  记过 hash」的文件，本机手改/本地提交的从来不在账上。（1208：geo-1008 退役，apply 的
  keep-overlay 只剩手工直推的 `_hotfix/state.json`；rules 账本仍由 pull_rules.ps1 读写。）

判据（1109 二次修订：按内容，不按 commit sha）：
  ❌ 旧判据「客户机独有 commit 改到的文件」被实测证伪——两边 git 历史被重写过，同一改动
     两边 sha 不同，于是公司机自己的旧提交也被算成「客户机独有」。首版在示例企业D机上报出 208 件
     「客户机领先」，其中 `wb_poll_inbox.ps1`（公司机 624 行 / 客户机 418 行）、
     `runtime/selfcheck.js`（2664 / 2102）明明是公司机领先。让门禁天天误报＝门禁会被关掉。
  ✅ 现判据：逐文件比**行集合**（去空行、去行尾空白、不计顺序 —— 顺序无关才能扛住重排/重缩进）：
       cust_only == 0                  → 客户机落后（正常，打包就是要把它们升上来）
       cust_only > 0 且 comp_only == 0 → **客户机纯领先**（公司机是客户机的子集）⇒ 强漂移，必拦
       cust_only > 0 且 comp_only > 0  → **双方都改**（真分叉）⇒ 需人工 merge，默认也拦
     每件都带取证（客户机 HEAD 上动过它的提交），但取证不参与判定。

本机状态文件不参与（per-machine，天然两边不同）：
  VERSION.json（每台机自己的版本号）、config.json（portBand/recycle*/externalInstances/usb*
  这几个本机键由 apply 保留本机值）。判它们漂移只会制造噪声。

用法：
  python scripts/check_customer_baseline_drift.py                  # 体检，只读
  python scripts/check_customer_baseline_drift.py --strict         # 有漂移即退 1（打包前门禁）
  python scripts/check_customer_baseline_drift.py --strict --lane-scope
        # 1112：只体检热修车道（现仅 rules；geo-1008 于 1208 退役）真正下发的文件。默认范围是
        # 更新包 903 件白名单，对只发十几件的热修车道属过度拦截；make_update_package 仍用全量。
  python scripts/check_customer_baseline_drift.py --json           # 机器可读
  python scripts/check_customer_baseline_drift.py --warn-only      # 双方都改只告警不拦（只拦纯领先）
  python scripts/check_customer_baseline_drift.py --sync-from longding --apply
        # 把该客户机 HEAD 的漂移文件写回公司机工作树（只覆盖不删除；写前逐件备份到
        # 临时文件/baseline-drift-backup/<ts>/），供人工 review 后提交。不给 --apply 只预演。

退出码：0 无（可拦的）漂移 / 1 有 / 2 环境问题（找不到裸仓等，**不代表通过**）
"""
import argparse
import collections
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from wsroot import WS_ROOT              # noqa: E402  工作空间根：从脚本自身位置反推（正本 wsroot.py，不写死绝对路径）
WS = str(WS_ROOT)
ROOT = os.path.join(WS, 'publish-pipeline')
DEFAULT_OPS = r'D:/path/to/ops-share\wbops'
DEFAULT_COMMITS = 500
# 「双方都改」的降噪阈值：客户机独有的行要够多、占比够大，才算真分叉。
# 实测（1109）：AGENTS.md / media-plan.json / example_b.md 在客户机上只「多 1 行」，那是段落被重排
# 后切出的碎行，不是客户机写的修复。按「多一行就拦」会把门禁变成天天误报的噪声源——
# 门禁一旦烦人就会被关掉，等于没有。
MIN_NOVEL = 3
MIN_NOVEL_RATIO = 0.002

# 每台机自己的状态，天然不同 —— 判漂移只会制造噪声（1109 实测：VERSION.json 每次都上榜）
MACHINE_LOCAL = {
    'publish-pipeline/VERSION.json',
    'publish-pipeline/config.json',
}

import make_update_package as MUP       # noqa: E402  白名单唯一来源（HERE 已在上方插入 sys.path）


def git(args, cwd=None, ok_fail=False):
    p = subprocess.run(['git', '-c', 'safe.directory=*'] + args, cwd=cwd,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if p.returncode != 0 and not ok_fail:
        raise RuntimeError('git %s 失败: %s' % (' '.join(args), p.stderr.decode('utf-8', 'replace')[:300]))
    return p.returncode, p.stdout.decode('utf-8', 'replace')


def package_rels_to_ws():
    """更新包白名单 → 工作空间根相对路径集合（包内 `_wsroot_/x` 去掉前缀，其余加 publish-pipeline/）。"""
    out = set()
    for rel in MUP.collect():
        r = str(rel).replace('\\', '/')
        if r.startswith(MUP.WSROOT_PREFIX + '/'):
            out.add(r[len(MUP.WSROOT_PREFIX) + 1:])
        else:
            out.add('publish-pipeline/' + r)
    return out


def lane_rels_to_ws():
    """1208：只剩 rules 一条热修车道真正会下发的文件。

    正本＝rules-bundle.json.files，别在这里再抄一份名单。
    判据默认拿更新包 903 件白名单，而 hotfix_publish 现在只发 rules(11)：把更新包
    门的漂移算到热修车道头上＝过度拦截；反过来给那些件登记豁免又会削弱更新包门。按实发
    清单判，两边都不失守（1112 定；geo-1008 车道 1208 退役后只剩 rules）。
    """
    out = set()
    cfg = os.path.join(ROOT, 'rules-bundle.json')
    d = json.load(io.open(cfg, encoding='utf-8'))
    out |= set(str(r).replace('\\', '/') for r in d['files'])
    return out


def repos(ops_root):
    """{机器名: 裸仓路径}。机器名＝wbops 下的目录名（与 return/<m>/ 同一套名字）。"""
    found = {}
    if not os.path.isdir(ops_root):
        return found
    for name in sorted(os.listdir(ops_root)):
        d = os.path.join(ops_root, name)
        if not os.path.isdir(d) or name.startswith('_'):
            continue          # _selftest 等夹具不是客户机
        for f in os.listdir(d):
            if f.endswith('.git') and os.path.isdir(os.path.join(d, f)):
                found[name] = os.path.join(d, f)
    return found


def head_blobs(repo):
    """客户机 HEAD 的 {路径: blob sha}（一次 ls-tree，比逐件 rev-parse 快两个数量级）。"""
    rc, out = git(['--git-dir=' + repo, 'ls-tree', '-r', 'HEAD'], ok_fail=True)
    if rc != 0:
        return None
    m = {}
    for line in out.splitlines():
        # 100644 blob <sha>\t<path>
        try:
            meta, path = line.split('\t', 1)
            parts = meta.split()
            if len(parts) >= 3 and parts[1] == 'blob':
                m[path.strip()] = parts[2]
        except ValueError:
            continue
    return m


def local_sha(rel_ws):
    """工作树文件按 git blob 算法算 sha1（与 ls-tree 同口径，可直比）。"""
    p = os.path.join(WS, rel_ws)
    if not os.path.isfile(p):
        return None, None
    data = io.open(p, 'rb').read()
    h = hashlib.sha1(b'blob %d\0' % len(data))
    h.update(data)
    return h.hexdigest(), len(data.decode('utf-8', 'replace').splitlines())


def batch_blobs(repo, shas):
    """一次 cat-file --batch 取回多个 blob 内容，避免几百次进程启动。"""
    if not shas:
        return {}
    p = subprocess.Popen(['git', '-c', 'safe.directory=*', '--git-dir=' + repo, 'cat-file', '--batch'],
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    payload = ('\n'.join(sorted(set(shas))) + '\n').encode()
    out, _ = p.communicate(payload)
    res, i = {}, 0
    while i < len(out):
        j = out.find(b'\n', i)
        if j < 0:
            break
        header = out[i:j].decode('utf-8', 'replace').split()
        i = j + 1
        if len(header) < 3 or header[1] == 'missing':
            continue
        sha, size = header[0], int(header[2])
        res[sha] = out[i:i + size]
        i += size + 1          # 内容后跟一个换行
    return res


def norm_lines(raw_bytes):
    """行集合归一：去空行、去行尾空白（顺序无关，靠 collections.Counter 抵消）。"""
    text = raw_bytes.decode('utf-8', 'replace') if isinstance(raw_bytes, bytes) else raw_bytes
    return collections.Counter(l.rstrip() for l in text.splitlines() if l.strip())


_HIST_CACHE = {}


def ever_added_lines(rel, max_commits=300):
    """公司机这个文件历史上「曾经加过」的行集合（1109 二次修订的降噪层）。

    为什么需要：客户机落后 3–5 天时，它那版里的若干行是**公司机的旧内容**，行集合比对会把它们
    算成「客户机独有」。实测 `auth-manager/server.js`（公司机 1993 行 / 客户机 1968 行）就多 1 行
    这种旧内容，首版把它判成「双方都改」，75 个候选里大半是这种噪声。
    判据：客户机独有的行，若在公司机该文件的历史里出现过 ⇒ 那是旧版残留，不是客户机自己写的修复。
    成本实测 ~100ms/文件（server.js 300 个提交 216KB 输出），只在 cust_only>0 的候选上跑。
    """
    if rel in _HIST_CACHE:
        return _HIST_CACHE[rel]
    rc, out = git(['-C', WS, 'log', '--unified=0', '-p', '--format=',
                   '--max-count=%d' % max_commits, '--', rel], ok_fail=True)
    s = set()
    if rc == 0:
        for line in out.splitlines():
            if line.startswith('+') and not line.startswith('+++'):
                s.add(line[1:].rstrip())
    _HIST_CACHE[rel] = s
    return s


def file_commits(repo, rel, since_days):
    """取证：客户机 HEAD 近 N 天动过这个文件的提交（不参与判定）。"""
    rc, out = git(['--git-dir=' + repo, 'log', '--format=%h %ad %s', '--date=short',
                   '--since=%d days ago' % since_days, 'HEAD', '--', rel], ok_fail=True)
    if rc != 0:
        return []
    return [x.strip()[:110] for x in out.splitlines() if x.strip()][:3]


def scan_machine(machine, repo, whitelist, since_days):
    blobs = head_blobs(repo)
    if blobs is None:
        return None, '裸仓读不到（%s）' % repo

    diff_ids = []       # 需要取内容比行的：[(rel, sha)]
    absent = 0          # 客户机没有该文件（公司机新增 ⇒ 正常领先）
    for rel in whitelist:
        lsha, _ = local_sha(rel)
        rsha = blobs.get(rel)
        if lsha and rsha and lsha == rsha:
            continue
        if rsha is None:
            absent += 1
            continue
        diff_ids.append((rel, rsha))

    contents = batch_blobs(repo, [s for _, s in diff_ids])
    ahead, both, minor, behind = [], [], [], 0
    for rel, rsha in diff_ids:
        rbytes = contents.get(rsha)
        lpath = os.path.join(WS, rel)
        if rbytes is None or not os.path.isfile(lpath):
            behind += 1
            continue
        rcnt, lcnt = norm_lines(rbytes), norm_lines(io.open(lpath, 'rb').read())
        cust_lines = list((rcnt - lcnt).elements())
        comp_only = sum((lcnt - rcnt).values())
        if not cust_lines:
            behind += 1
            continue
        hist = ever_added_lines(rel)
        novel = [l for l in cust_lines if l not in hist]
        if not novel:
            behind += 1          # 独有的行全是公司机旧内容 ⇒ 只是落后，不是客户机改的
            continue
        nremote = len(rbytes.decode('utf-8', 'replace').splitlines())
        row = {'path': rel,
               'local_lines': sum(1 for _ in io.open(lpath, 'rb')),
               'remote_lines': nremote,
               'cust_only': len(cust_lines), 'novel': len(novel), 'comp_only': comp_only,
               'commits': file_commits(repo, rel, since_days)}
        if comp_only == 0:
            ahead.append(row)          # 公司机是它的子集：无论多几行都是净损失，一律拦
        elif len(novel) >= MIN_NOVEL and (nremote and len(novel) / nremote >= MIN_NOVEL_RATIO):
            both.append(row)           # 真分叉
        else:
            behind += 1                # 只多几个碎行（重排/重折行）⇒ 归入落后，不拦
            minor.append(row)

    return {'machine': machine, 'repo': repo, 'head': head_sha(repo),
            'whitelist': len(whitelist), 'absent': absent, 'behind': behind,
            'ahead': ahead, 'both': both, 'minor': minor, 'since_days': since_days, 'err': None}, None


def head_sha(repo):
    _, out = git(['--git-dir=' + repo, 'rev-parse', '--short=8', 'HEAD'], ok_fail=True)
    return out.strip()


WAIVER_FILE = os.path.join(ROOT, 'baseline-drift-waivers.json')


def load_waivers():
    """已登记的「已知且接受」差异。没有豁免清单＝一件都不豁免（缺省严）。

    为什么要这个口子：真分叉（双方都改）有时是**有意的**（客户机那条业务线就该用自己那版），
    但「整条门禁关掉」和「逐件登记豁免」是两件事——前者会让所有文件重新失守，后者留痕可审。
    条目：{"path": 相对工作空间根的路径, "machine": 机器名或 "*",
           "reason": 一句为什么, "expiresAt": "YYYY-MM-DD"（可省；过期即失效）}
    """
    if not os.path.isfile(WAIVER_FILE):
        return {}, []
    try:
        d = json.load(io.open(WAIVER_FILE, encoding='utf-8'))
    except Exception as e:
        print('⚠ 豁免清单读不动（%s）⇒ 按「一件都不豁免」处理：%s' % (WAIVER_FILE, e))
        return {}, []
    today = time.strftime('%Y-%m-%d')
    good, expired = {}, []
    for w in (d.get('waivers') or []):
        p = str(w.get('path') or '').replace('\\', '/').strip()
        if not p:
            continue
        exp = str(w.get('expiresAt') or '').strip()
        if exp and exp < today:
            expired.append(w)
            continue
        good[(p, str(w.get('machine') or '*'))] = w
    return good, expired


def main():
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument('--ops-root', default=DEFAULT_OPS)
    ap.add_argument('--strict', action='store_true', help='有可拦漂移即退 1（打包前门禁）')
    ap.add_argument('--warn-only', dest='warn_only', action='store_true',
                    help='「双方都改」只告警不拦（只拦「客户机纯领先」这种无争议的）')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--commits', type=int, default=DEFAULT_COMMITS,
                    help='（保留兼容，现判据不按 commit 数取数）')
    ap.add_argument('--since-days', dest='since_days', type=int, default=30,
                    help='取证窗口：列哪些提交动过该文件（默认 30 天）')
    ap.add_argument('--machine', help='只看这台机')
    ap.add_argument('--lane-scope', dest='lane_scope', action='store_true',
                    help='只体检热修车道实发清单（rules；geo-1008 已退役）；默认＝更新包全量白名单')
    ap.add_argument('--sync-from', dest='sync_from', help='把该客户机 HEAD 的漂移文件写回公司机工作树')
    ap.add_argument('--apply', action='store_true', help='配合 --sync-from：真的写盘（默认只预演）')
    a = ap.parse_args()

    whitelist = (lane_rels_to_ws() if a.lane_scope else package_rels_to_ws()) - MACHINE_LOCAL
    rp = repos(a.ops_root)
    if a.machine:
        rp = {k: v for k, v in rp.items() if k == a.machine}
    if not rp:
        print('❌ 在 %s 下没找到任何客户机裸仓（*.git）⇒ 门禁未生效（不是通过）' % a.ops_root)
        return 2

    results, block_total = [], 0
    waivers, waivers_expired = load_waivers()
    for m, repo in rp.items():
        r, err = scan_machine(m, repo, whitelist, a.since_days)
        if err:
            print('⚠ %s：%s' % (m, err))
            continue
        # 登记过豁免的降到「已豁免」，不再计入拦截
        r['waived'] = []
        for bucket in ('ahead', 'both'):
            keep = []
            for d in r[bucket]:
                w = waivers.get((d['path'], m)) or waivers.get((d['path'], '*'))
                if w:
                    d['waiver'] = w
                    r['waived'].append(d)
                else:
                    keep.append(d)
            r[bucket] = keep
        block = len(r['ahead']) + (0 if a.warn_only else len(r['both']))
        block_total += block
        results.append(r)

    if a.json:
        print(json.dumps({'whitelist_size': len(whitelist), 'blocking': block_total,
                          'scope': 'lanes' if a.lane_scope else 'update-package',
                          'warn_only': a.warn_only, 'machines': results},
                         ensure_ascii=False, indent=1))
        return 1 if (a.strict and block_total) else 0

    scope_word = '热修两条车道实发清单' if a.lane_scope else '更新包白名单'
    print('%s %d 件（已剔除本机状态件 %d 件）；客户机 %d 台'
          % (scope_word, len(whitelist), len(MACHINE_LOCAL), len(results)))
    if not results:
        print('⚠ 没有任何机器可体检 ⇒ 门禁未生效（不是通过）')
        return 2
    if waivers_expired:
        print('⚠ 豁免清单里 %d 条已过期（按失效处理）：%s'
              % (len(waivers_expired), '、'.join(str(w.get('path')) for w in waivers_expired[:3])))

    for r in results:
        print('\n== %s ==  HEAD %s' % (r['machine'], r['head']))
        print('   客户机落后 %d 件（正常）／客户机无此文件 %d 件（公司机新增，正常）'
              % (r['behind'], r['absent']))
        if r['ahead']:
            print('   ⛔ 客户机纯领先 %d 件（公司机是它的子集，打包＝删客户机的修复）' % len(r['ahead']))
            for d in r['ahead']:
                print('      %s   公司机 %s 行 / 客户机 %s 行   (新增 %d 行，公司机历史里没有)'
                      % (d['path'], d['local_lines'], d['remote_lines'], d['novel']))
                for c in d['commits']:
                    print('         ← %s' % c)
        if r['both']:
            tag = '⚠' if a.warn_only else '⛔'
            print('   %s 双方都改 %d 件（真分叉，只能人工 merge）' % (tag, len(r['both'])))
            for d in r['both']:
                print('      %s   公司机 %s 行 / 客户机 %s 行   (客户机新增 %d / 公司机新增 %d)'
                      % (d['path'], d['local_lines'], d['remote_lines'],
                         d['novel'], d['comp_only']))
                for c in d['commits']:
                    print('         ← %s' % c)
        if r.get('waived'):
            print('   ✅ 已豁免 %d 件（baseline-drift-waivers.json 登记过，不拦打包）' % len(r['waived']))
            for d in r['waived']:
                print('      %s   ← %s' % (d['path'], str(d['waiver'].get('reason') or '(没写理由)')[:70]))
        if r.get('minor'):
            print('   ℹ 另有 %d 件只差几个碎行（重排/重折行，判为落后，不拦）' % len(r['minor']))

    if block_total:
        print('\n结论：%d 个文件会被下次打包盖掉客户机上的版本。' % block_total)
        print('处置：`--sync-from <机器> --apply` 把这版写回工作树（自动备份）→ `git diff` review → 提交 → 再打包。')
        print('      真分叉（双方都改）的件只能人工 merge，不能整件覆盖。')
    else:
        print('\n结论：可拦漂移为 0，可以打包。')
        if any(r['both'] for r in results):
            print('      （--warn-only：上面「双方都改」的那些只告警，未计入拦截）')

    if a.sync_from:
        target = None
        for r in results:
            if r['machine'] == a.sync_from:
                target = r
        if not target:
            print('❌ --sync-from 指定的机器不在体检结果里：%s' % a.sync_from)
            return 2
        cand = target['ahead'] + target['both']
        if not cand:
            print('该机器无漂移，无需同步')
            return 0
        ts = time.strftime('%Y%m%d-%H%M%S')
        bdir = os.path.join(WS, '临时文件', 'baseline-drift-backup', ts)
        print('\n%s同步 %d 件 → 公司机工作树（备份 %s）'
              % ('[APPLY] ' if a.apply else '[DRYRUN] ', len(cand), bdir))
        for d in cand:
            src = os.path.join(WS, d['path'])
            if not a.apply:
                print('   将写 %s  (%s)' % (d['path'], '双方都改，抄过去会丢公司机独有的 %d 行' % d['comp_only']
                                            if d['comp_only'] else '纯领先，可直接抄'))
                continue
            if os.path.isfile(src):
                os.makedirs(os.path.dirname(os.path.join(bdir, d['path'])), exist_ok=True)
                shutil.copy2(src, os.path.join(bdir, d['path']))
            rc, out = git(['--git-dir=' + target['repo'], 'show', 'HEAD:' + d['path']], ok_fail=True)
            if rc != 0:
                print('   ⚠ 取不到 %s' % d['path'])
                continue
            os.makedirs(os.path.dirname(src), exist_ok=True)
            io.open(src, 'w', encoding='utf-8', newline='').write(out)
            print('   ✔ 写入 %s' % d['path'])
        if a.apply:
            print('\n⚠ 已写盘但**未提交**。请 `git diff` 逐件 review 后提交，再打包。')
        return 0

    return 1 if (a.strict and block_total) else 0


if __name__ == '__main__':
    sys.exit(main())
