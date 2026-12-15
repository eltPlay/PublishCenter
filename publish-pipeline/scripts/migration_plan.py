# -*- coding: utf-8 -*-
"""migration_plan.py —— 版本感知的迁移/更新计划器（1028）。

解决两个问题：
  1. 目标机（新电脑/已部署机器）先看「本机版本 vs 包版本」，再决定装不装、装哪个；
     增量包是累计包，只装最高版本，不按 r 号逐个补。
  2. 打包机（U 盘/暂存位刷新）先看「base 层变没变」，再决定重打整体包还是只出增量包；
     base 未变时不再为一笔文本改动磨 2 GB 的盘。

用法（目标机）:
  python publish-pipeline/scripts/migration_plan.py --packages <更新包目录>
  python publish-pipeline/scripts/migration_plan.py --packages <更新包目录> --apply
  python publish-pipeline/scripts/migration_plan.py --packages <更新包目录> --apply --strict-base
    # --strict-base：底座指纹不一致就拒绝（新机/换底座时用；默认只告警）
  python publish-pipeline/scripts/migration_plan.py --json    # 机器可读

用法（打包机，U 盘/暂存位刷新）:
  python publish-pipeline/scripts/migration_plan.py --source-status --json \
      --full-dir <暂存位> --export-dir <工作空间>/导出整体包 --update-dir <暂存位>/发布更新包
  python publish-pipeline/scripts/migration_plan.py --write-handoff <暂存位> ...

退出码: 0=有可用计划或已是最新 / 1=执行失败 / 2=参数或数据源坏了
"""
import argparse
import hashlib
import json
import os
import sys
import time
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import package_provenance  # noqa: E402
import apply_update_package as A  # noqa: E402

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

FULL_RE = None
try:
    import re
    FULL_RE = re.compile(r'^(?:WorkbuddyWorkSpace|PublishCenter)-V(\d+)\.zip$', re.I)
except Exception:
    pass


def _ws_root(value=None):
    if value:
        return os.path.abspath(os.path.expanduser(value))
    # HERE = <ws>/publish-pipeline/scripts
    return os.path.dirname(os.path.dirname(HERE))


def _vkey(v):
    return A.ver_tuple(v) or (0, 0, 0, 0, 0)


def _size(path):
    try:
        return os.path.getsize(path)
    except OSError:
        return None


def _sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def _full_version_from_name(path):
    m = FULL_RE.match(os.path.basename(path)) if FULL_RE else None
    return ('V' + m.group(1)) if m else ''


def find_full_packages(dirs):
    out = []
    seen = set()
    for d in dirs:
        if not d or not os.path.isdir(d):
            continue
        for name in os.listdir(d):
            if not (FULL_RE and FULL_RE.match(name)):
                continue
            path = os.path.abspath(os.path.join(d, name))
            if path in seen:
                continue
            seen.add(path)
            prov = None
            try:
                prov = package_provenance.read(path)
            except Exception as e:
                prov = {'_error': str(e)[:120]}
            base_fp = (prov or {}).get('basePayloadFingerprint')
            if not base_fp:
                try:
                    base_fp, _n = package_provenance.zip_payload_fingerprint(path)
                except Exception:
                    base_fp = None
            out.append({
                'path': path,
                'file': name,
                'packageVersion': _full_version_from_name(path),
                'repoVersion': (prov or {}).get('repoVersion'),
                'gitHead': (prov or {}).get('gitHead'),
                'basePayloadFingerprint': base_fp,
                'size': _size(path),
                'mtime': os.path.getmtime(path),
                'provenanceError': (prov or {}).get('_error'),
            })
    return sorted(out, key=lambda x: (int((x['packageVersion'] or 'V0')[1:] or 0), x['mtime']), reverse=True)


def find_updates(dirs):
    out = []
    seen = set()
    for d in dirs:
        if not d or not os.path.isdir(d):
            continue
        for name in os.listdir(d):
            if not (name.startswith('PublishCenter-update-') and name.endswith('.zip')):
                continue
            path = os.path.abspath(os.path.join(d, name))
            if path in seen:
                continue
            seen.add(path)
            # 1029：版本取包内锚点（kind → MANIFEST → 文件名），改名副本也能定版；
            # 读不出的包单独标 unknown，调用方不得把它当成「不需要装」。
            dv = A.declared_versions(path)
            ver = dv['effective']
            meta = {}
            try:
                with zipfile.ZipFile(path) as z:
                    meta = A.read_package_kind(z)
            except Exception:
                meta = {}
            out.append({
                'path': path,
                'file': name,
                'version': ver or '',
                'versionUnknown': bool(dv.get('unknown')),
                'versionSources': {k: dv.get(k) for k in ('filename', 'manifest', 'kind')},
                'basePayloadFingerprint': meta.get('basePayloadFingerprint'),
                'gitHead': meta.get('gitHead'),
                'size': _size(path),
                'mtime': os.path.getmtime(path),
            })
    return sorted(out, key=lambda x: (_vkey(x['version']), x['mtime']), reverse=True)


def _local(workspace):
    ver = A.repo_version(os.path.join(workspace, 'publish-pipeline'))
    try:
        anchor, _n = package_provenance.anchor(workspace)
    except Exception:
        anchor = None
    return ver, anchor


def target_plan(workspace, packages_dir, strict_base=False):
    local_ver, local_anchor = _local(workspace)
    updates = find_updates([packages_dir])
    newer = [u for u in updates if _vkey(u['version']) > _vkey(local_ver)]
    unknown = [u for u in updates if not A.ver_tuple(u.get('version') or '')]
    plan = {
        'mode': 'target',
        'workspace': workspace,
        'localVersion': local_ver,
        'localBaseFingerprint': local_anchor,
        'packagesDir': packages_dir,
        'latestAvailable': updates[0] if updates else None,
        'newerCount': len(newer),
        'unknownVersions': [{'file': u['file'], 'path': u['path'],
                             'versionSources': u.get('versionSources')} for u in unknown],
        'action': 'up-to-date',
        'selected': None,
        'baseMismatch': None,
        'warnings': [],
    }
    if not updates:
        plan['warnings'].append('包目录里没有 PublishCenter-update-*.zip')
        return plan
    if unknown:
        plan['warnings'].append('目录里有 %d 个包读不出版本（文件名/清单/锚点都无有效版本），'
                                '不能当成「已是最新」忽略: %s'
                                % (len(unknown), '、'.join(u['file'] for u in unknown[:5])))
    if not newer:
        if unknown:
            plan['action'] = 'review-unknown'
            plan['warnings'].append('没有比本机新的包，但存在无法定版的包；先人工核对来源/版本再看是否装')
        else:
            top = updates[0]
            note = '本机版本不低于目录里的最高版本，不需要应用'
            # 号是派生的（1013 起），所以「同号」只说明这一号被复灌过，**谁更新要靠 git 祖先关系判**——
            # 1106 这条一开始写成「不同就提醒装」，方向恰好反了（本机 r45、包 r45 但包的 gitHead 是本机祖先，
            # 那时该说的是「这包没本机新」）。判据正本＝package_provenance.head_relation，两处读包口共用一条。
            if top.get('version') == local_ver:
                rel, _mine = package_provenance.head_relation(workspace, top.get('gitHead'))
                if rel == 'head-is-ancestor':
                    note += ('；⚠ 同号但包内 gitHead 比本机新 ⇒ 这包里有本机没有的件（号被复灌过），'
                             + '别按「不需要应用」停手；出包侧的拦法＝make_update_package 的出包口闸')
                    plan['sameVersionReissue'] = True
                elif rel == 'other-is-ancestor':
                    note += ('；同号且包内 gitHead(%s) 是本机 HEAD(%s) 的祖先 ⇒ 包比本机旧，装它不会带来新件' % (
                             (top.get('gitHead') or '')[:9], _mine[:9]))
                elif rel == 'diverged':
                    note += '；⚠ 同号但本机与包已分叉（各有对方没有的提交）⇒ 先核对来源再动，别直接盖'
                    plan['sameVersionReissue'] = True
                elif rel == 'unknown':
                    note += '（本机无 .git 或那枚提交不在本仓 ⇒ 只能按号判，方向判不出如实认）'
                else:
                    note += '（号与 gitHead 都相同＝真正的同内容）'
            plan['warnings'].append(note)
        return plan
    selected = newer[0]
    plan['action'] = 'apply'
    plan['selected'] = selected
    base = selected.get('basePayloadFingerprint')
    if base and local_anchor:
        plan['baseMismatch'] = (base != local_anchor)
        if plan['baseMismatch']:
            msg = ('底座指纹不一致：包 %s… / 本机 %s…；本包只带代码与文本层，'
                   '不是从同一整体包起家的机器应先取匹配的整体包' % (base[:10], local_anchor[:10]))
            if strict_base:
                plan['action'] = 'refuse-base-mismatch'
                plan['warnings'].append(msg)
            else:
                plan['warnings'].append(msg + '（默认只告警；新机请加 --strict-base）')
    elif base and not local_anchor:
        plan['warnings'].append('本机底座指纹算不出，跳过底座比对')
    if len(newer) > 1:
        plan['warnings'].append('目录里有 %d 个比本机新的包；累计包只装最高版本 %s，中间版本不用逐个补'
                                % (len(newer), selected['version']))
    return plan


def source_plan(workspace, full_dirs, update_dir):
    local_ver, local_anchor = _local(workspace)
    fulls = find_full_packages(full_dirs)
    reusable = [f for f in fulls if local_anchor and f.get('basePayloadFingerprint') == local_anchor]
    updates = find_updates([update_dir])
    latest_update = updates[0] if updates else None
    update_needed = (not latest_update) or (_vkey(latest_update['version']) < _vkey(local_ver))
    plan = {
        'mode': 'source',
        'workspace': workspace,
        'localVersion': local_ver,
        'localBaseFingerprint': local_anchor,
        'fullDirs': list(full_dirs),
        'updateDir': update_dir,
        'fullPackages': fulls,
        'reusableFull': reusable[0] if reusable else None,
        'latestUpdate': latest_update,
        'fullNeeded': not reusable,
        'updateNeeded': update_needed,
        'recommended': ('full' if not reusable else ('update' if update_needed else 'none')),
        'warnings': [],
    }
    if not fulls:
        plan['warnings'].append('没有整体包：需要重打一个作为新机底座')
    elif not reusable:
        plan['warnings'].append('现有整体包的底座指纹与本机不一致：需要重打整体包')
    if latest_update and _vkey(latest_update['version']) > _vkey(local_ver):
        plan['warnings'].append('更新包 %s 比本机 VERSION 新，先收尾升号再刷新' % latest_update['version'])
    return plan


def _rel(path, base):
    try:
        return os.path.relpath(path, base)
    except ValueError:
        return path


def _git_read(args, cwd):
    """Best-effort git read (1112). None on any failure -- never guesses a value."""
    import subprocess
    try:
        p = subprocess.run(['git'] + list(args), cwd=cwd, capture_output=True,
                           text=True, encoding='utf-8', errors='replace', timeout=20)
        if p.returncode != 0:
            return None
        return (p.stdout or '').strip() or None
    except Exception:
        return None


def _tree_stat(path):
    """(file count, byte total) for a tree; a missing tree is (0, 0)."""
    files = 0
    total = 0
    for sub, _dirs, names in os.walk(path):
        for name in names:
            try:
                files += 1
                total += os.path.getsize(os.path.join(sub, name))
            except OSError:
                pass
    return files, total


def media_freshness(workspace):
    """1112: how far the handoff medium lags this box. Reads publishcenter.usbPath
    (1102 config key) and its bare-repo main. status: ok | behind | unknown.
    'unknown' is fail-closed: a missing read is NEVER reported as 'clean'."""
    out = {
        'status': 'unknown',
        'note': '出包时刻快照，不作现行值；日常以 runtime/selfcheck.js「9d. 交接介质新鲜度」现读为准。',
    }
    usb = _git_read(['config', '--get', 'publishcenter.usbPath'], workspace)
    out['usbPath'] = usb
    if not usb:
        out['reason'] = 'publishcenter.usbPath 读不到'
        return out
    mh = _git_read(['--git-dir=' + usb, 'rev-parse', 'main'], workspace)
    lh = _git_read(['rev-parse', 'HEAD'], workspace)
    out['mediaHead'] = mh
    out['localHead'] = lh
    if not mh or not lh:
        out['reason'] = '裸仓 main 或本机 HEAD 读不到（介质不在位／无 .git）'
        return out
    ahead = _git_read(['rev-list', '--count', mh + '..HEAD'], workspace)
    if not ahead or not ahead.isdigit():
        out['reason'] = '领先笔数算不出（介质 HEAD 不是本机对象）'
        return out
    out['commitsBehind'] = int(ahead)
    out['mediaHeadAt'] = _git_read(['show', '-s', '--format=%cI', mh], workspace)
    out['localHeadAt'] = _git_read(['show', '-s', '--format=%cI', lh], workspace)
    out['status'] = 'ok' if int(ahead) == 0 else 'behind'
    return out


def obsolete_packages(out_dir, keep_names):
    """1112: enumerate stale packages, REPORT ONLY. Deleting anything on the
    medium still needs an explicit nod (1106 D-segment rule)."""
    items = []
    if not os.path.isdir(out_dir):
        return items
    keep = set(x for x in keep_names if x)
    upd_dir = os.path.join(out_dir, '发布更新包')
    cand = []
    for name in os.listdir(out_dir):
        if FULL_RE and FULL_RE.match(name):
            cand.append((name, os.path.join(out_dir, name)))
    if os.path.isdir(upd_dir):
        for name in os.listdir(upd_dir):
            if name.startswith('PublishCenter-update-') and name.endswith('.zip'):
                cand.append(('发布更新包/' + name, os.path.join(upd_dir, name)))
    for rel, path in sorted(cand):
        if os.path.basename(path) in keep:
            continue
        try:
            st = os.stat(path)
            items.append({'file': rel, 'size': st.st_size,
                          'mtime': time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(st.st_mtime))})
        except OSError:
            continue
    return items


def write_handoff(out_dir, workspace, full_dirs, update_dir, asset_mirror=None, freshness_override=None):
    os.makedirs(out_dir, exist_ok=True)
    sp = source_plan(workspace, full_dirs, update_dir)
    full = sp.get('reusableFull')
    upd = sp.get('latestUpdate')
    fresh = freshness_override if freshness_override is not None else media_freshness(workspace)
    data = {
        'schema': 1,
        'generatedAt': time.strftime('%Y-%m-%d %H:%M:%S'),
        'workspaceVersion': sp['localVersion'],
        'basePayloadFingerprint': sp['localBaseFingerprint'],
        'mediaFreshness': fresh,
        'fullPackage': None,
        'latestUpdate': None,
        'assetMirror': None,
        'recommended': sp['recommended'],
        'warnings': list(sp['warnings']),
        # 1102：U 盘会中途掉线 ⇒ 新机第一步不是解压，是先把包落到本机再解。机器可读的一份放这里；
        # 人读版＝steps.newMachine[0] 与包内 恢复指引.txt（同一规则，由 build_guide 生成）。
        'copyFirst': {
            'why': 'U 盘会中途掉线/接触不良；先在目标机落地一份再解压，断的那一步可重来，解压不会被中途打断',
            'landingDir': 'D:/迁移落地',
            'items': ['fullPackage', '发布更新包/', '解压整体包.bat', 'extract_full_package.ps1'],
            'verify': 'Get-FileHash <zip> -Algorithm SHA256 与 fullPackage.sha256 比对，对上了才解压',
            'then': '用本机副本解压到工作空间约定根（路径与开关见包内 恢复指引.txt 第 1 步；不要用资源管理器拖拽 / Expand-Archive）',
        },
        'machineRole': 'consumer',
        'machineRoleNote': '新机＝纯消费者：不建暂存位(D:/Agent工作软件迁移)、不跑 usb_full_refresh.ps1；只有用户明确要求出包时才转 producer。出包机那份暂存位按 1112 定瘦版保留（git 裸仓＋现行包＋asset-mirror＋白名单工具格），别整目录拷上介质',
        'steps': {
            'onPlug': [
                '插上介质后先跑 runtime\\python\\python.exe -X utf8 工具脚本\\resolve_handoff_media.py（不带参数＝只查；1112：该脚本没有 --check 开关）',
                '盘符若漂了：唯一候选才 --apply 重指，多候选必须 --pick <字母> 点名；盘符一律现读 publishcenter.usbPath，不在任何脚本里写死字母',
            ],
            'newMachine': [
                '-1) 先读 mediaFreshness：status=behind 或 commitsBehind>0 ⇒ 这块介质停在旧版本，先让出包机跑一次全刷再装，别拿它当最新版交付',
                '0) 先把 fullPackage 整份拷到本机（落地目录 D:/迁移落地），校验 sha256 与 fullPackage.sha256 一致，再从【本机副本】解压——U 盘会中途掉线，直接在盘上解压断了会留下无法判断进度的混合态',
                '0b) 这台新机是纯消费者：不要建暂存位(D:/Agent工作软件迁移)、不要跑 usb_full_refresh.ps1 / make_full_package.py；那是出包机角色，用户明确要求出包时才做',
                '1) 用包内 解压整体包.bat 解压 fullPackage（受保护路径保留目标机已有内容）',
                '2) 双击工作空间根的 恢复环境.bat（注册 PATH + 自检）',
                '2b) 配图不在整体包/增量包里：按 assetMirror.dirs 里本企业的 files/bytes 逐项核对后，把 企业配图/<企业>/ 拷到目标机同名目录（否则配图门禁找不到图）',
                '3) 先跑 migration_plan.py --packages <本目录>/发布更新包（不带 --apply）看判向；确认包版本 > 本机版本再 --apply --strict-base（底座指纹不一致会拒装，别把补丁当地基）',
                '3b) 重跑一次 恢复环境.bat（增量包会更新它，新增的启动步骤要再执行一次）',
                '4) 双击 publish-pipeline/start-auth-manager.bat 重启；页面头部核对版本号',
                '5) 逐平台重新授权（Cookie 跨机/重装必失效）',
                '6) 装后复验：页面版本 == 交接清单 workspaceVersion；check_rule_integrity.js 0 问题；check_doc_refs.js 悬空 0；确认 企业配图/ 本企业图片在位',
            ],
            'existingMachine': [
                '0) 先跑 what_package.py / migration_plan.py --packages（不带 --apply）判方向：包版本 ≤ 本机版本 ⇒ 不要装（显式旧包会被 apply 拒绝）',
                '1) 关闭 9876 前先确认没有进行中的发布/授权（check_publish_busy.js）；回退按 规范/发布打包与迁移.md「更新包预检、回滚与恢复演练（1023）」节',
                '2) python publish-pipeline/scripts/migration_plan.py --packages <本目录>/发布更新包 --apply --strict-base',
                '3) 双击 start-auth-manager.bat 重启，核对页面版本号',
                '4) 装后复验：check_rule_integrity.js 0 问题 / check_doc_refs.js 悬空 0 / 企业配图/ 在位；不对按第 1 步的回滚演练退回',
            ],
        },
    }
    if fresh.get('status') == 'behind':
        data['warnings'].append('交接介质落后本机 %s 笔提交：装包前先让出包机跑一次全刷' % fresh.get('commitsBehind'))
    elif fresh.get('status') == 'unknown':
        data['warnings'].append('交接介质新鲜度读不出（fail-closed，不判「盘是干净的」）：现读 publishcenter.usbPath 后再判')
    if full:
        data['fullPackage'] = {
            'file': full['file'],
            'relativePath': _rel(full['path'], out_dir),
            'packageVersion': full.get('packageVersion'),
            'repoVersion': full.get('repoVersion'),
            'gitHead': full.get('gitHead'),
            'basePayloadFingerprint': full.get('basePayloadFingerprint'),
            'size': full.get('size'),
            'sha256': _sha256(full['path']),
        }
    if data['fullPackage']:
        # 1112: let the first reader on a new machine see that this package is a
        # self-consistent HEAD snapshot, not a mix of committed + in-flight edits.
        try:
            with zipfile.ZipFile(full['path']) as _z:
                _cb = json.loads(_z.read('CLEAN-BASE.json').decode('utf-8'))
            data['fullPackage']['cleanBase'] = {
                'enabled': bool(_cb.get('enabled')),
                'baseCommit': _cb.get('baseCommit'),
                'substitutedCount': len(_cb.get('substitutedFiles') or []),
                'excludedUntrackedCount': len(_cb.get('excludedUntracked') or []),
            }
        except (KeyError, OSError, ValueError, zipfile.BadZipFile):
            data['fullPackage']['cleanBase'] = None   # pre-1112 package: say so, do not guess
    if upd:
        data['latestUpdate'] = {
            'file': upd['file'],
            'relativePath': _rel(upd['path'], out_dir),
            'version': upd['version'],
            'basePayloadFingerprint': upd.get('basePayloadFingerprint'),
            'size': upd.get('size'),
            'sha256': _sha256(upd['path']),
        }
    if asset_mirror and os.path.isdir(asset_mirror):
        ent_root = os.path.join(asset_mirror, '企业配图')
        dirs = []
        if os.path.isdir(ent_root):
            dirs = sorted(d for d in os.listdir(ent_root) if os.path.isdir(os.path.join(ent_root, d)))
        manifest_at = None
        try:
            with open(os.path.join(asset_mirror, 'asset_mirror_manifest.json'), 'r', encoding='utf-8-sig') as _mf:
                manifest_at = json.load(_mf).get('at')
        except (OSError, ValueError):
            manifest_at = None
        data['assetMirror'] = {
            'relativePath': _rel(asset_mirror, out_dir),
            'enterpriseDirs': dirs,
            'manifestAt': manifest_at,
            # 1112: per-enterprise counts, so a new machine can verify what it copied.
            # On 1112 the stick was 58 enterprise images behind with nothing reporting it.
            'dirs': dict((d, dict(zip(('files', 'bytes'), _tree_stat(os.path.join(ent_root, d))))) for d in dirs),
            'note': '配图不在整体包/增量包里；按目标企业取对应子目录、按 dirs 的 files/bytes 核对，别整池全拷。',
        }
    keep_names = set()
    if data['fullPackage']:
        keep_names.add(data['fullPackage']['file'])
    if data['latestUpdate']:
        keep_names.add(data['latestUpdate']['file'])
    data['obsoletePackages'] = {
        'policy': 'report-only',
        'why': '1112：介质上的老包只报不删；删任何一个都要用户单独点头（1106 D 段口径）。新包先逐件 md5 复验 SAME 再谈清理。',
        'items': obsolete_packages(out_dir, keep_names),
    }
    path = os.path.join(out_dir, '迁移交接清单.json')
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write('\n')
    os.replace(tmp, path)
    return path, data


def print_plan(p):
    if p['mode'] == 'target':
        print('本机版本: %s' % (p['localVersion'] or '(读不到)'))
        print('包目录: %s' % p['packagesDir'])
        if p['action'] == 'up-to-date':
            print('结论: up-to-date（不需要应用）')
        elif p['action'] == 'review-unknown':
            print('结论: 无法判定（目录里无更新版本，但存在读不出版本的包；见下方清单）')
        elif p['action'] == 'refuse-base-mismatch':
            print('结论: 拒绝应用（底座不匹配）')
        else:
            print('结论: 可应用 %s（%s）' % (p['selected']['file'], p['selected']['version']))
        for u in p.get('unknownVersions') or []:
            src = u.get('versionSources') or {}
            print('  ? 无法定版: %s（文件名 %s / 清单 %s / 锚点 %s）'
                  % (u['file'], src.get('filename') or '无', src.get('manifest') or '无', src.get('kind') or '无'))
        for w in p['warnings']:
            print('⚠ ' + w)
        return
    print('本机版本: %s' % (p['localVersion'] or '(读不到)'))
    print('重底座指纹: %s' % (p['localBaseFingerprint'] or '(算不出)'))
    print('整体包: %s' % ((p['reusableFull'] or {}).get('file') or '(无可复用)'))
    print('最新更新包: %s' % ((p['latestUpdate'] or {}).get('version') or '(无)'))
    print('结论: %s' % {'full': '重打整体包', 'update': '只出增量包', 'none': '无需出新包'}[p['recommended']])
    for w in p['warnings']:
        print('⚠ ' + w)


def main(argv=None):
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument('--workspace', default=None)
    ap.add_argument('--packages', default=None, help='目标机：更新包目录（默认 <ws>/发布更新包）')
    ap.add_argument('--update-dir', default=None, help='打包机：增量包目录')
    ap.add_argument('--full-dir', action='append', default=[], help='打包机：整体包目录，可重复')
    ap.add_argument('--export-dir', default=None, help='打包机：默认再搜 <ws>/导出整体包')
    ap.add_argument('--source-status', action='store_true', help='打包机：判断该重打整体包还是只出增量包')
    ap.add_argument('--write-handoff', default=None, metavar='DIR', help='写 迁移交接清单.json 到 DIR')
    ap.add_argument('--asset-mirror', default=None, help='配图镜像目录（写进交接清单；不参与版本判定）')
    ap.add_argument('--apply', action='store_true', help='目标机：应用最高版本的更新包')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--force', action='store_true')
    ap.add_argument('--force-old', action='store_true')
    ap.add_argument('--strict-base', action='store_true')
    opts = ap.parse_args(argv)

    ws = _ws_root(opts.workspace)
    if not os.path.isdir(os.path.join(ws, 'publish-pipeline')):
        print('❌ 不是发布中心工作空间: %s' % ws)
        return 2

    if opts.source_status or opts.write_handoff:
        full_dirs = list(opts.full_dir)
        if opts.export_dir:
            full_dirs.append(os.path.abspath(opts.export_dir))
        else:
            full_dirs.append(os.path.join(ws, '导出整体包'))
        update_dir = os.path.abspath(opts.update_dir or os.path.join(ws, '发布更新包'))
        sp = source_plan(ws, full_dirs, update_dir)
        if opts.write_handoff:
            path, data = write_handoff(os.path.abspath(opts.write_handoff), ws, full_dirs, update_dir,
                                       asset_mirror=opts.asset_mirror)
            sp['handoff'] = {'path': path, 'fullPackage': data.get('fullPackage'),
                             'latestUpdate': data.get('latestUpdate')}
        if opts.json:
            print(json.dumps(sp, ensure_ascii=False))
        else:
            print_plan(sp)
            if opts.write_handoff:
                print('交接清单: %s' % sp['handoff']['path'])
        return 0

    packages_dir = os.path.abspath(opts.packages or os.path.join(ws, '发布更新包'))
    plan = target_plan(ws, packages_dir, strict_base=opts.strict_base)
    if opts.json:
        print(json.dumps(plan, ensure_ascii=False))
    else:
        print_plan(plan)

    if not opts.apply:
        return 0
    if plan['action'] == 'up-to-date':
        return 0
    if plan['action'] == 'refuse-base-mismatch':
        return 2
    selected = plan['selected']
    print('应用: %s' % selected['file'])
    try:
        p = A.preflight_package(selected['path'], workspace=ws, force=opts.force,
                                force_old=opts.force_old, explicit=True,
                                check_service=True, strict_base=opts.strict_base,
                                origin='migration_plan')
        for w in p.get('warnings') or []:
            print('⚠ ' + w)
        rc = A.apply_plan(p, force=opts.force)
        return rc
    except A.UpdateError as e:
        print('❌ 应用失败: %s' % e)
        return 1
    except Exception as e:
        print('❌ 应用失败（未预期）: %s' % e)
        return 1


if __name__ == '__main__':
    sys.exit(main())
