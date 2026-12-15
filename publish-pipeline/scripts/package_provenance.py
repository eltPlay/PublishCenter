#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""整体包的**内容锚点**：包是从哪个 git HEAD、哪个 base 层指纹打出来的。

## 为什么需要（1017，用户问「老是打包算不算设计问题」）
整体包 2.5 GB，但今天两次重打的真实差量是 V27→V28 **+455 KB**、V28→V29 **+58 KB**——
半兆的变化磨了两趟 2.46 GB 的盘写（那块盘 1013 起判定在坏）。根因不是打得勤，是**包无法自证新旧**：
`打包清单.txt` 只有打包时间，包里没有 git HEAD，甚至包内那份 `full-package-versions.json`
记的还是 `last_issued: 28`（比它自己小一号）。「包比仓旧几笔」只能靠人记 ⇒ 只能靠重打消焦虑。

有了锚点，「该不该重打」变成一条测量：**base 层没变 且 只差文本 N 笔 ⇒ 走 git/增量包，别重打**。

## 三件事
1. `compute()` 打包时算锚点（git HEAD/branch、仓内 VERSION、base 指纹、条目数）。
2. `read(zip)` 从包里读回来；`describe(zip)` 现算「差 N 笔 + base 变没变」给门禁用。
3. `--selftest` 假夹具证明每条分支真能红（本仓纪律：没证明能红的断言等于没断言）。

## base 指纹的边界（别当内容哈希用）
指纹＝对 base 目录（`BASE_TOPS`）内每个文件的「相对路径:字节数」排序后取 md5。
它抓得住**增删文件、换版本、体积变化**，抓不住「字节数恰好一样的内容修改」——
那类属于文本层/代码层，本来就该由 git 负责（base 层是 runtime/chrome/node_modules 这些不进 git 的运行时）。
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT_DEFAULT = str(HERE.parent.parent)          # scripts → publish-pipeline → 工作空间根
PROV_NAME = 'package-provenance.json'
BASE_TOPS = ('runtime', 'chrome-win64', 'node_modules')
# 打包器按设计排掉的 base 子目录＝**唯一正本**（make_full_package.SKIP_PREFIXES['runtime'] 读这里）。
# 1126 实测：postgresql 运行时 889MB/21k 件暂不进通用包（Phase 2 落地前）；现算清单若不排它，
# base 载荷指纹永远对不上（V52 包内 20566 件 vs 本机 41795 件）⇒ selfcheck 9c 天天报「该重打」、
# U 盘全刷每次白重打 2.4GB。新增排除项必须改这里，别只改打包器。
PACK_SKIP_PREFIXES = {
    'runtime': ('postgresql-17.6/', 'node.bak-22.22.2/', 'python312.bak-20261108/'),
}
# 1028：base 层里也有**随代码走**的文件（runtime/selfcheck.js 进 git、setup-env.ps1 随包更新）。
# 它们由增量包携带，不该让「整体包 base 变了」这条判据天天响——否则改一行门禁就要求重打 2.5 GB。
BASE_TEXT_FILES = {'runtime/selfcheck.js', 'runtime/setup-env.ps1'}


def _git(root, args):
    r"""⚠ 必须显式 encoding：介质根/路径自 1017 起含中文，锁 UTF-8 才不会按 cp936 炸读者线程
    （同 1017 那次全刷退 1 的根因；判据见 selfcheck「UTF-8 另外两半」）。"""
    try:
        p = subprocess.run(['git'] + args, cwd=root, capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=120)
    except (OSError, subprocess.SubprocessError):
        return None, ''
    return p.returncode, ((p.stdout or '').strip() or '')


def head_relation(root, other_head):
    r"""本机 HEAD 与另一枚提交（＝包内 gitHead）的祖先关系。

    返回 (关系, 本机 HEAD)：'same' / 'other-is-ancestor'（包那枚是本机祖先＝本机更新，包是旧那份）/
    'head-is-ancestor'（本机是那枚的祖先＝**包里有本机没有的件**）/ 'diverged' / 'unknown'。
    为什么放这里而不是各写一份：读包的两处（migration_plan 的目标机判据、what_package 的一句话判型）
    必须给同一条结论——1106 那次就是两处各写「同版本」的措辞，方向写反了才发现（号是派生的，
    同号只说明「这一号被复灌过」，到底谁更新只能问 git 的祖先关系）。"""
    oh = (other_head or '').strip()
    rc0, mine = _git(root, ['rev-parse', 'HEAD'])
    if rc0 or not mine or not oh:
        return 'unknown', ''
    rc_r, resolved = _git(root, ['rev-parse', '--verify', oh + '^{commit}'])
    if rc_r != 0 or not resolved:
        return 'unknown', mine          # 那枚提交不在本仓（异机建的包/被 gc 掉），别硬判方向
    oh = resolved
    if oh == mine:
        return 'same', mine
    rc_a, _a = _git(root, ['merge-base', '--is-ancestor', oh, 'HEAD'])
    rc_b, _b = _git(root, ['merge-base', '--is-ancestor', 'HEAD', oh])
    if rc_a is None or rc_b is None:
        return 'unknown', mine
    if rc_a == 0 and rc_b != 0:
        return 'other-is-ancestor', mine
    if rc_b == 0 and rc_a != 0:
        return 'head-is-ancestor', mine
    if rc_a != 0 and rc_b != 0:
        return 'diverged', mine
    return 'unknown', mine

def base_files(rel_paths):
    return [r for r in rel_paths if r.split('/', 1)[0] in BASE_TOPS]


def base_payload_files(rel_paths):
    r"""base 层里**不由增量包携带**的那部分（重二进制/运行时）＝决定「要不要重打整体包」。"""
    return [r for r in base_files(rel_paths)
            if str(r).replace('\\', '/') not in BASE_TEXT_FILES]


def _fingerprint_pairs(pairs):
    h = hashlib.md5()
    n = 0
    for rel, size in sorted(pairs):
        h.update(('%s:%d\n' % (rel, int(size))).encode('utf-8'))
        n += 1
    return h.hexdigest(), n


def fingerprint(rel_paths, root):
    r"""对「相对路径:字节数」排序取 md5。只做元数据，不读内容。"""
    pairs = []
    for rel in base_files(rel_paths):
        try:
            size = os.path.getsize(os.path.join(root, rel.replace('/', os.sep)))
        except OSError:
            size = -1
        pairs.append((rel, size))
    return _fingerprint_pairs(pairs)


def payload_fingerprint(rel_paths, root):
    r"""只算 base 层里增量包带不走的部分（BASE_TEXT_FILES 除外）。"""
    pairs = []
    for rel in base_payload_files(rel_paths):
        try:
            size = os.path.getsize(os.path.join(root, rel.replace('/', os.sep)))
        except OSError:
            size = -1
        pairs.append((rel, size))
    return _fingerprint_pairs(pairs)


def zip_payload_fingerprint(zip_path):
    r"""从 zip 条目算同一口径的 base 指纹；旧包没有 basePayloadFingerprint 时用它补算。"""
    with zipfile.ZipFile(zip_path) as z:
        pairs = [(str(i.filename).replace('\\', '/'), i.file_size)
                 for i in z.infolist()
                 if not i.is_dir() and str(i.filename).replace('\\', '/').split('/', 1)[0] in BASE_TOPS
                 and str(i.filename).replace('\\', '/') not in BASE_TEXT_FILES]
    return _fingerprint_pairs(pairs)


def anchor(root):
    r"""当前工作空间的重底座指纹，供增量包/迁移计划比对。"""
    return payload_fingerprint(_walk_base(root), root)


def read_version(root):
    try:
        with open(os.path.join(root, 'publish-pipeline', 'VERSION.json'), encoding='utf-8') as f:
            return json.load(f).get('version')
    except (OSError, ValueError):
        return None


def compute(root, files, vtag=None, git_head=None, repo_version=None,
            worktree_dirty=None, source=None):
    r"""打包时调用。`files` 用「实际写进包的相对路径」，与包内容同温。

    1207 tag 冻结：`--from-tag` 构建时工作树可能与 tag 不同，调用方显式传 git_head/repo_version，
    并传 worktree_dirty=0、source='tag:<tag>'——锚点描述的是**包内容**，不是当前工作树。
    旧调用（位置参数三个）行为不变。
    """
    if git_head is None:
        rc_head, head = _git(root, ['rev-parse', 'HEAD'])
        git_head = head if rc_head == 0 and head else None
    if repo_version is None:
        repo_version = read_version(root)
    if worktree_dirty is None:
        rc_cnt, dirty_out = _git(root, ['status', '--porcelain'])
        worktree_dirty = (len([x for x in (dirty_out or '').splitlines() if x.strip()])
                          if rc_cnt == 0 else None)
    rc_br, branch = _git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
    fp, nb = fingerprint(files, root)
    pfp, pnb = payload_fingerprint(files, root)
    return {
        'schema': 1,
        'packageVersion': vtag,
        'builtAt': time.strftime('%F %T'),
        'gitHead': git_head,
        'gitBranch': branch if rc_br == 0 and branch else None,
        'repoVersion': repo_version,
        'worktreeDirty': worktree_dirty,
        'packageSource': source,
        'baseFingerprint': fp,
        'baseFileCount': nb,
        # 1028：真正决定「要不要重打整体包」的指纹——排除随增量包走的 base 文本件。
        'basePayloadFingerprint': pfp,
        'basePayloadFileCount': pnb,
        'baseTextFiles': sorted(BASE_TEXT_FILES),
        'entryCount': len(files),
        'baseTops': list(BASE_TOPS),
    }


def read(zip_path):
    r"""读包内锚点。返回 dict；缺该条目返 None（＝早于 1017 的包）；读不出/解析不了抛 ValueError。"""
    with zipfile.ZipFile(zip_path) as z:
        names = [n for n in z.namelist() if n.replace('\\', '/') == PROV_NAME]
        if not names:
            return None
        data = z.read(names[0])
    obj = json.loads(data.decode('utf-8-sig'))
    if not isinstance(obj, dict):
        raise ValueError('锚点不是对象：%r' % (str(obj)[:60],))
    return obj


def commits_between(root, old_head):
    r"""`old_head..HEAD` 差几笔。拿不到就 None（**别当成 0**——那是「一致」的假信号）。"""
    if not old_head:
        return None
    rc, _ = _git(root, ['cat-file', '-e', '%s^{commit}' % old_head])
    if rc != 0:
        return None          # 本机没这个对象（别的机器打的包/被 gc 掉）
    rc, out = _git(root, ['rev-list', '--count', '%s..HEAD' % old_head])
    try:
        return int(out)
    except ValueError:
        return None


def describe(zip_path, root=None):
    root = root or ROOT_DEFAULT
    out = {'zip': str(zip_path), 'provenance': None, 'error': None}
    try:
        prov = read(zip_path)
    except (OSError, zipfile.BadZipFile, ValueError, KeyError) as e:
        out['error'] = '读锚点失败：%s: %s' % (type(e).__name__, str(e)[:120])
        return out
    out['provenance'] = prov
    if prov is None:
        return out
    cur_fp, _ = fingerprint(_walk_base(root), root)
    cur_pfp, _ = payload_fingerprint(_walk_base(root), root)
    out['currentBaseFingerprint'] = cur_fp
    out['currentBasePayloadFingerprint'] = cur_pfp
    out['baseChanged'] = (prov.get('baseFingerprint') != cur_fp)
    # 1028：旧包没有这个字段时，用 zip 条目现算——不能因为旧包没写就当成「没变」。
    stored_pfp = prov.get('basePayloadFingerprint')
    if not stored_pfp:
        try:
            stored_pfp, _ = zip_payload_fingerprint(zip_path)
        except (OSError, zipfile.BadZipFile):
            stored_pfp = None
    if stored_pfp:
        out['basePayloadChanged'] = (stored_pfp != cur_pfp)
    else:
        out['basePayloadChanged'] = out['baseChanged']
    out['ahead'] = commits_between(root, prov.get('gitHead'))
    out['headMatches'] = (out['ahead'] == 0 and not out['basePayloadChanged'])
    return out


def _walk_base(root):
    r"""现算 base 清单（门禁侧用）：只走 BASE_TOPS，不碰 2.5 GB 的其它部分。"""
    rels = []
    for top in BASE_TOPS:
        base = os.path.join(root, top)
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, names in os.walk(base):
            dirnames[:] = [d for d in dirnames if d != '__pycache__' and not d.startswith('.tmp')]
            for n in names:
                # 1020：与 make_full_package.collect() 同口径——*.log/*.bak/.tmp* 不进包，
                # 也就不该参与 base 指纹。否则 runtime/libreoffice/.../*.log 与
                # chrome-win64/debug.log 会让门禁永远报「base 层变了、该重打整体包」（纯误报）。
                if n.endswith(('.log', '.bak')) or n.startswith('.tmp'):
                    continue
                rel = os.path.relpath(os.path.join(dirpath, n), root).replace('\\', '/')
                top = rel.split('/', 1)[0]
                if any(rel.startswith(top + '/' + pre) for pre in PACK_SKIP_PREFIXES.get(top, ())):
                    continue
                rels.append(rel)
    return rels


# ────────────────────────────── 夹具自测 ──────────────────────────────
def selftest():
    r"""证明四类判定都真能出：无锚点 / 锚点完好 / HEAD 差 N 笔 / base 变了 / 锚点损坏。"""
    import io
    tmp = Path(str(Path(__file__).resolve().parent.parent.parent / '临时文件' / 'prov_fixture'))
    if tmp.exists():
        shutil.rmtree(tmp)
    (tmp / 'runtime').mkdir(parents=True)
    (tmp / 'chrome-win64').mkdir()
    (tmp / 'runtime' / 'node').mkdir()
    (tmp / 'runtime' / 'node' / 'node.exe').write_bytes(b'x' * 10)
    (tmp / 'chrome-win64' / 'chrome.exe').write_bytes(b'y' * 20)
    (tmp / 'publish-pipeline').mkdir()
    (tmp / 'publish-pipeline' / 'VERSION.json').write_text('{"version":"9.9.9-r1"}', encoding='utf-8')
    root = str(tmp)

    def mkzip(path, prov):
        with zipfile.ZipFile(path, 'w', zipfile.ZIP_STORED) as z:
            z.writestr('runtime/node/node.exe', 'x' * 10)
            if prov is not None:
                if isinstance(prov, bytes):
                    z.writestr(PROV_NAME, prov)
                else:
                    z.writestr(PROV_NAME, json.dumps(prov, ensure_ascii=False))

    checks = []
    fp_ok, n_ok = fingerprint(_walk_base(root), root)

    p_no = tmp / 'no_prov.zip'
    mkzip(p_no, None)
    checks.append(('缺锚点 → provenance=None 而不是报错',
                   describe(p_no, root)['provenance'] is None and describe(p_no, root)['error'] is None))

    p_good = tmp / 'good.zip'
    mkzip(p_good, {'schema': 1, 'packageVersion': 'V99', 'gitHead': None, 'baseFingerprint': fp_ok,
                   'repoVersion': '9.9.9-r1'})
    d = describe(p_good, root)
    checks.append(('锚点一致 → baseChanged=False', d['baseChanged'] is False))
    checks.append(('HEAD 取不到 → ahead 为 None（不当 0 用）', d['ahead'] is None))

    p_old = tmp / 'oldbase.zip'
    mkzip(p_old, {'schema': 1, 'baseFingerprint': 'deadbeef' * 4, 'gitHead': None})
    checks.append(('base 变了 → baseChanged=True', describe(p_old, root)['baseChanged'] is True))

    p_bad = tmp / 'bad.zip'
    mkzip(p_bad, b'{ this is not json ')
    checks.append(('锚点损坏 → error 非空（fail-closed）', bool(describe(p_bad, root)['error'])))

    # compute() 侧：指纹要随 base 内容增减而变
    f1, c1 = fingerprint(_walk_base(root), root)
    (tmp / 'runtime' / 'node' / 'extra.dll').write_bytes(b'z' * 7)
    f2, c2 = fingerprint(_walk_base(root), root)
    checks.append(('base 加一个文件 → 指纹变、计数 +1', f1 != f2 and c2 == c1 + 1))
    prov = compute(root, _walk_base(root), vtag='V99')
    checks.append(('compute 落齐字段', all(k in prov for k in
                 ('schema', 'packageVersion', 'gitHead', 'repoVersion', 'baseFingerprint',
                  'basePayloadFingerprint', 'baseFileCount', 'basePayloadFileCount'))))
    checks.append(('compute 的 VERSION 读到仓内值', prov['repoVersion'] == '9.9.9-r1'))
    checks.append(('非 base 目录不进指纹', fingerprint(['publish-pipeline/VERSION.json'] + _walk_base(root),
                                                    root)[1] == c2))
    # 1028：base 里的「随代码走」文件改了，不能让重底座指纹变——否则改门禁就要求重打 2.5 GB。
    before_pfp, _ = payload_fingerprint(_walk_base(root), root)
    (tmp / 'runtime' / 'selfcheck.js').write_bytes(b'gate code v1')
    after_pfp, _ = payload_fingerprint(_walk_base(root), root)
    full_fp, _ = fingerprint(_walk_base(root), root)
    checks.append(('base 文本件变化不影响重底座指纹（整包指纹仍会变）',
                   before_pfp == after_pfp and full_fp != f2))
    zfp, zn = zip_payload_fingerprint(p_good)
    checks.append(('zip 指纹按 base 条目算', zn == 1 and len(zfp) == 32))

    # 1126：现算清单必须与打包器同口径——postgresql-17.6 那 21k 件若算进来，载荷指纹永远不等
    (tmp / 'runtime' / 'postgresql-17.6' / 'pgsql').mkdir(parents=True)
    (tmp / 'runtime' / 'postgresql-17.6' / 'pgsql' / 'pg.exe').write_bytes(b'q' * 9)
    checks.append(('打包器排掉的 runtime 子目录（postgresql-17.6）不进现算指纹',
                   'runtime/postgresql-17.6/pgsql/pg.exe' not in _walk_base(root)))

    shutil.rmtree(tmp)
    ok = 0
    for name, passed in checks:
        print('  %s %s' % ('✅' if passed else '❌', name))
        ok += 1 if passed else 0
    print('\n夹具 %d/%d 通过（未过的分支＝这条门禁可能永远不会红）' % (ok, len(checks)))
    return 0 if ok == len(checks) else 1


def main(argv):
    if '--selftest' in argv:
        return selftest()
    args = [a for a in argv[1:] if not a.startswith('--')]
    if not args:
        print(__doc__)
        print('用法：python package_provenance.py <包.zip>   # 打印锚点与「差 N 笔 / base 变没变」JSON')
        return 2
    out = describe(args[0])
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    print(json.dumps(out, ensure_ascii=False))
    return 0 if not out.get('error') else 1


if __name__ == '__main__':
    raise SystemExit(main(sys.argv))
