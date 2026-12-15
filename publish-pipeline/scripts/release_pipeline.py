#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""release_pipeline.py —— 发版四步一条命令（1207 定）。

    打 tag → 从 tag 出包 → 发布到共享位 → 校验 LATEST

为什么要它（1207 真实事故）：说好按 r28 打包，随后两笔提交落地，派生号跳到 r30，
r28 变成「同号不同内容」被闸门拦下。根因＝版本号与包内容都跟着**工作树**走。
现在版本在**发布点冻结**：tag 带版本与日期，包严格从 tag 构建，tag 之后的提交不影响包。

进行中的一步：发布说明冻结为 tag 后，除更新包外还**从同一 tag 生成并发布 rules 与 specs
两份清单**，版本号都＝本次发版号（1207 修 rules；1208 修 specs：共享位 specs 清单曾停在
旧版，两台客户机报 12 处 AGENTS.md/规范册差异）。失败时包、LATEST、两份清单一起回退。

用法（公司机，工作区根）：
  runtime\python\python.exe publish-pipeline\scripts\release_pipeline.py
  ... --no-publish                 只打 tag 与出包，不推共享位
  ... --dry-run                    只打印计划，不写任何东西
  ... --share-root D:/path/to/ops-share\deploy --keep 3
  ... --allow-baseline-drift       跳过客户机基线漂移门（默认开，见 make_update_package.py）
  ... --allow-dirty                允许待提交的实质改动（默认拒绝：tag 会漏掉未提交内容）

退出码：0 成功 / 2 预检 / 3 版本或 tag 冲突 / 4 出包 / 5 发布（包或规则/specs 清单） / 6 校验 / 7 并发锁。
失败回退：本次创建的 tag 会删除；已推共享位的包会移除、LATEST 恢复旧值；
本地包默认移除（--keep-artifacts 可保留取证）。发版冻结提交（chore(release)）不重写历史，
它是非信号提交，不影响下一次发版号。
"""
import argparse
import datetime
import fnmatch
import glob
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
WS_DEFAULT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
import gen_release  # noqa: E402  # 版本派生与 tag 命名唯一正本

VER_FILE = os.path.join('publish-pipeline', 'VERSION.json')
CHANGELOG_FILE = 'CHANGELOG.md'
RULES_CFG_REL = 'publish-pipeline/rules-bundle.json'
SPECS_CFG_REL = 'publish-pipeline/specs-bundle.json'
PKG_DIR = '发布更新包'
LOCK_REL = os.path.join('publish-pipeline', 'out', 'release.lock')
VER_RE = re.compile(r'^(\d{4})\.(\d{2})\.(\d{2})(?:\.(\d{4,})|-r(\d+))$')
_ACTIVE_STATE = None

# ────────────────────────── 发版单一清单（1208） ──────────────────────────
# 发版产物散在 VERSION.json / tag / 发布更新包 / 共享位 LATEST 四处，实测过 VERSION=0008
# 而 tag 与包停在 0007 的不一致。这里在发版成功后追加一条事实记录，读方＝scripts/who_is_current.js
# 与 runtime/selfcheck.js「1bj」。清单只记录产物，不生成版本号。
LEDGER_REL = os.path.join('publish-pipeline', 'references', 'release-ledger.json')
FULL_PKG_DIR = '导出整体包'


def _ledger_path(repo):
    return os.path.join(repo, LEDGER_REL)


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def load_release_ledger(repo):
    p = _ledger_path(repo)
    if not os.path.isfile(p):
        return {'entries': []}
    with open(p, encoding='utf-8-sig') as f:
        data = json.load(f)
    if not isinstance(data.get('entries'), list):
        data['entries'] = []
    return data


def _ledger_package(path, repo):
    return {'name': os.path.basename(path),
            'path': os.path.relpath(path, repo).replace('\\', '/'),
            'sha256': _sha256_file(path),
            'bytes': os.path.getsize(path)}


def find_full_package(repo, version):
    """在 导出整体包/ 里按包内 VERSION.json 找本次发版号对应的整体包；没有返回 None。"""
    d = os.path.join(repo, FULL_PKG_DIR)
    if not os.path.isdir(d):
        return None
    for f in sorted(glob.glob(os.path.join(d, '*.zip')), key=os.path.getmtime, reverse=True):
        try:
            with zipfile.ZipFile(f) as z:
                v = json.loads(z.read('VERSION.json').decode('utf-8-sig')).get('version')
        except (OSError, KeyError, ValueError, zipfile.BadZipFile):
            continue
        if v == version:
            return _ledger_package(f, repo)
    return None


def append_release_ledger(repo, version, tag, update_zip, share_root=None, share_zip=None,
                          published=False, generated_at=None):
    """追加一条发版记录（同 version+tag 重跑时替换，不重复堆叠）。"""
    entry = {
        'version': version,
        'tag': tag,
        'updatePackage': _ledger_package(update_zip, repo)
        if update_zip and os.path.isfile(update_zip) else None,
        'fullPackage': find_full_package(repo, version),
        'shareRoot': share_root or None,
        'sharePackage': os.path.join(share_root, 'updates', os.path.basename(share_zip)).replace('\\', '/')
        if share_root and share_zip else None,
        'published': bool(published),
        'generatedAt': generated_at or datetime.datetime.now().astimezone().isoformat(timespec='seconds'),
    }
    data = load_release_ledger(repo)
    data['entries'] = [e for e in data['entries']
                       if not (isinstance(e, dict) and e.get('version') == version and e.get('tag') == tag)]
    data['entries'].append(entry)
    data['updatedAt'] = entry['generatedAt']
    p = _ledger_path(repo)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    _atomic_write(p, json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    return entry



class ReleaseError(Exception):
    def __init__(self, msg, code=1):
        super().__init__(msg)
        self.code = code


def log(msg=''):
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    print(msg, flush=True)


def git(repo, args, timeout=180):
    try:
        p = subprocess.run(['git', '-C', repo] + args, capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=timeout)
    except (OSError, subprocess.SubprocessError) as e:
        return 1, '', str(e)
    return p.returncode, (p.stdout or '').strip(), (p.stderr or '').strip()


def ver_tuple(v):
    return gen_release.ver_tuple(v)


def ver_date(v):
    """版本串的日期前缀（两代通用）。"""
    m = re.match(r'^(\d{4}\.\d{2}\.\d{2})', (v or '').strip())
    return m.group(1) if m else ''


def read_version(repo):
    try:
        with open(os.path.join(repo, VER_FILE), encoding='utf-8') as f:
            return json.load(f).get('version')
    except (OSError, ValueError):
        return None


def package_path(repo, version):
    return os.path.join(repo, PKG_DIR, 'PublishCenter-update-%s.zip' % version)


def git_show_bytes(repo, ref, rel):
    """读 ref（tag）里一个 blob 的原始字节；不存在返回 None。"""
    try:
        p = subprocess.run(['git', '-C', repo, 'show', '%s:%s' % (ref, rel)],
                           capture_output=True, timeout=120)
    except (OSError, subprocess.SubprocessError) as e:
        raise ReleaseError('读 %s:%s 失败：%s' % (ref, rel, e), 4)
    return p.stdout if p.returncode == 0 else None


def _safe_rel(rel):
    rel = str(rel).replace('\\', '/').strip()
    parts = rel.split('/')
    if not rel or rel.startswith('/') or ':' in rel or any(p in ('', '.', '..') for p in parts):
        return None
    return rel


def export_tag_rules(repo, tag):
    """把 tag 里的规则名单和名单内每个文件导出到临时目录。

    返回 (tmpdir, entries, roster)。entries = [{rel, sha256, bytes}]。
    内容只来自 tag：release 冻结之后工作树再变，也不会混进这一版规则清单。
    """
    raw = git_show_bytes(repo, tag, RULES_CFG_REL)
    if raw is None:
        raise ReleaseError('tag %s 里没有 %s，无法生成规则清单' % (tag, RULES_CFG_REL), 4)
    try:
        roster = json.loads(raw.decode('utf-8-sig'))
    except (UnicodeDecodeError, ValueError) as e:
        raise ReleaseError('tag %s 的 rules-bundle.json 不是合法 JSON：%s' % (tag, e), 4)
    rels = [str(x) for x in (roster.get('files') or [])]
    if not rels:
        raise ReleaseError('tag %s 的规则名单为空（拒绝发布空清单）' % tag, 4)

    tmp = tempfile.mkdtemp(prefix='release-rules-')
    try:
        _write(os.path.join(tmp, 'publish-pipeline', 'rules-bundle.json'), raw, binary=True)
        ver_raw = git_show_bytes(repo, tag, VER_FILE)
        if ver_raw is not None:
            _write(os.path.join(tmp, VER_FILE), ver_raw, binary=True)
        entries = []
        for item in rels:
            rel = _safe_rel(item)
            if not rel:
                raise ReleaseError('规则名单含非法路径：%r' % item, 4)
            data = git_show_bytes(repo, tag, rel)
            if data is None:
                raise ReleaseError('tag %s 缺少规则文件：%s' % (tag, rel), 4)
            _write(os.path.join(tmp, *rel.split('/')), data, binary=True)
            entries.append({'rel': rel, 'sha256': hashlib.sha256(data).hexdigest(),
                            'bytes': len(data)})
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    return tmp, entries, roster


def export_tag_specs(repo, tag):
    """把 tag 里的 specs 名单（AGENTS.md + 规范/*.md，剔除 rules 名册）导出到临时目录。

    「名单」不是第二份文件清单：include/excludeRoster/minFiles 取自 tag 内的
    publish-pipeline/specs-bundle.json，文件集合由 tag 树现算。这样新增一册规范只需
    在同一笔提交里放文件，发版会自动带上；缩水到 minFiles 以下则整次拒绝。
    """
    raw = git_show_bytes(repo, tag, SPECS_CFG_REL)
    if raw is None:
        raise ReleaseError('tag %s 里没有 %s，无法生成 specs 清单' % (tag, SPECS_CFG_REL), 4)
    try:
        cfg = json.loads(raw.decode('utf-8-sig'))
    except (UnicodeDecodeError, ValueError) as e:
        raise ReleaseError('tag %s 的 specs-bundle.json 不是合法 JSON：%s' % (tag, e), 4)
    includes = [str(x) for x in (cfg.get('include') or [])]
    if not includes:
        raise ReleaseError('tag %s 的 specs-bundle.json 没有 include 规则' % tag, 4)
    rules_raw = git_show_bytes(repo, tag, RULES_CFG_REL)
    if rules_raw is None:
        raise ReleaseError('tag %s 里没有 %s，无法做一文件一车道判定' % (tag, RULES_CFG_REL), 4)
    try:
        rules_rels = {str(x).replace('\\', '/') for x in (json.loads(
            rules_raw.decode('utf-8-sig')).get('files') or [])}
    except (UnicodeDecodeError, ValueError) as e:
        raise ReleaseError('tag %s 的 rules-bundle.json 不是合法 JSON：%s' % (tag, e), 4)

    rc, names, err = git(repo, ['-c', 'core.quotepath=false', 'ls-tree', '-r', '-z',
                                '--name-only', tag])
    if rc != 0:
        raise ReleaseError('读 tag %s 文件树失败：%s' % (tag, err), 4)
    tag_files = [x.replace('\\', '/') for x in names.split('\0') if x]
    rels = []
    for rel in tag_files:
        hit = False
        for pat in includes:
            if fnmatch.fnmatchcase(rel, pat) and rel.count('/') == pat.count('/'):
                hit = True
                break
        if not hit or rel in rules_rels:
            continue
        rels.append(rel)
    rels.sort()
    if not rels:
        raise ReleaseError('tag %s 的 specs 名单为空（拒绝发布空清单）' % tag, 4)
    try:
        min_files = int(cfg.get('minFiles') or 1)
    except (TypeError, ValueError):
        min_files = 1
    if len(rels) < min_files:
        raise ReleaseError('tag %s 的 specs 名单只有 %d 件 < minFiles=%d（拒绝发布缩水规则集）'
                           % (tag, len(rels), min_files), 4)

    tmp = tempfile.mkdtemp(prefix='release-specs-')
    try:
        _write(os.path.join(tmp, SPECS_CFG_REL), raw, binary=True)
        _write(os.path.join(tmp, RULES_CFG_REL), rules_raw, binary=True)
        ver_raw = git_show_bytes(repo, tag, VER_FILE)
        if ver_raw is not None:
            _write(os.path.join(tmp, VER_FILE), ver_raw, binary=True)
        entries = []
        for rel in rels:
            data = git_show_bytes(repo, tag, rel)
            if data is None:
                raise ReleaseError('tag %s 缺少 specs 文件：%s' % (tag, rel), 4)
            _write(os.path.join(tmp, *rel.split('/')), data, binary=True)
            entries.append({'rel': rel, 'sha256': hashlib.sha256(data).hexdigest(),
                            'bytes': len(data)})
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    return tmp, entries, cfg


def publish_specs_bundle(repo, share_root, tag, version):
    """从 tag 生成 specs 清单并发布到 <share>/specs，返回可回退的状态。

    与 rules 同号同 tag；发布后由 verify_specs() 回读断言。
    """
    tmp, entries, _ = export_tag_specs(repo, tag)
    specs_dir = os.path.join(share_root, 'specs')
    backup_root = tempfile.mkdtemp(prefix='release-specs-backup-')
    backup = os.path.join(backup_root, 'specs')
    existed = os.path.isdir(specs_dir)
    if existed:
        shutil.copytree(specs_dir, backup)
    state = {'specs_dir': specs_dir, 'specs_backup': backup if existed else None,
             'specs_dir_existed': existed, 'specs_published': False,
             'entries': entries, 'backup_root': backup_root}
    script = os.path.join(repo, 'publish-pipeline', 'scripts', 'publish_specs.ps1')
    if not os.path.isfile(script):
        shutil.rmtree(tmp, ignore_errors=True)
        shutil.rmtree(backup_root, ignore_errors=True)
        raise ReleaseError('找不到 publish_specs.ps1', 5)
    cmd = [powershell_exe(), '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
           '-ShareRoot', share_root, '-SourceRoot', tmp, '-Version', version,
           '-SourceRef', tag]
    log('   ' + ' '.join(cmd))
    rc = run_cmd(cmd, cwd=repo)
    if rc != 0:
        try:
            _restore_tree(backup if existed else None, specs_dir, existed)
        except OSError as e:
            log('   ⚠ specs 目录回退失败：%s' % e)
        shutil.rmtree(tmp, ignore_errors=True)
        shutil.rmtree(backup_root, ignore_errors=True)
        raise ReleaseError('specs 清单发布失败（publish_specs.ps1 exit=%d）' % rc, 5)
    shutil.rmtree(tmp, ignore_errors=True)
    state['specs_published'] = True
    return state


def _read_specs_manifest(path):
    """解析 specs/manifest.txt：首行元数据 + rel|sha256|bytes 条目。"""
    with open(path, encoding='utf-8-sig') as f:
        lines = [ln.strip() for ln in f if ln.strip()]
    if not lines:
        raise ValueError('清单为空')
    meta = {}
    head = lines[0]
    if not head.startswith('# specs-manifest'):
        raise ValueError('首行不是 # specs-manifest 头：%r' % head[:80])
    for tok in head[len('# specs-manifest'):].split():
        if '=' in tok:
            k, v = tok.split('=', 1)
            meta[k] = v
    entries = []
    for ln in lines[1:]:
        if ln.startswith('#'):
            continue
        parts = ln.split('|')
        if len(parts) < 2:
            continue
        entries.append({'rel': parts[0].replace('\\', '/'), 'sha256': parts[1].lower()})
    return meta, entries


def verify_specs(specs_state, version):
    """回读共享位 specs/manifest.txt：版本必须等于发版号，逐件哈希必须等于 tag。"""
    specs_dir = specs_state['specs_dir']
    mf_path = os.path.join(specs_dir, 'manifest.txt')
    try:
        meta, got_entries = _read_specs_manifest(mf_path)
    except (OSError, ValueError) as e:
        raise ReleaseError('校验 specs 清单读不到/看不懂：%s' % e, 6)
    if meta.get('version') != version:
        raise ReleaseError('specs manifest version=%r，与发版版本 %s 不一致'
                           % (meta.get('version'), version), 6)
    got = {e['rel']: e['sha256'] for e in got_entries}
    want = {e['rel']: e['sha256'] for e in specs_state['entries']}
    if set(got) != set(want):
        raise ReleaseError('specs manifest 文件集合与 tag 名单不一致：多 %s，少 %s'
                           % (sorted(set(got) - set(want)), sorted(set(want) - set(got))), 6)
    for rel, sha in want.items():
        p = os.path.join(specs_dir, rel.split('/')[-1])
        if not os.path.isfile(p):
            raise ReleaseError('共享位缺 specs 文件：%s' % rel, 6)
        with open(p, 'rb') as fh:
            h = hashlib.sha256(fh.read()).hexdigest()
        if h != sha:
            raise ReleaseError('共享位 specs 文件 %s 与 tag 字节不一致' % rel, 6)
    return version


def _restore_tree(backup, dest, existed):
    """把 dest 恢复成 backup（existed=False 时删除本次新建的 dest）。"""
    if existed:
        if not backup or not os.path.isdir(backup):
            return False
        if os.path.isdir(dest):
            shutil.rmtree(dest)
        shutil.copytree(backup, dest)
        return True
    if os.path.isdir(dest):
        shutil.rmtree(dest)
    return True


def publish_rules_bundle(repo, share_root, tag, version):
    """从 tag 生成规则清单并发布到 <share>/rules，返回可回退的状态。

    版本号显式取本次发版号，内容取同一 tag；发布后由 verify_rules() 回读断言。
    """
    tmp, entries, _ = export_tag_rules(repo, tag)
    rules_dir = os.path.join(share_root, 'rules')
    backup_root = tempfile.mkdtemp(prefix='release-rules-backup-')
    backup = os.path.join(backup_root, 'rules')
    existed = os.path.isdir(rules_dir)
    if existed:
        shutil.copytree(rules_dir, backup)
    state = {'rules_dir': rules_dir, 'rules_backup': backup if existed else None,
             'rules_dir_existed': existed, 'rules_published': False,
             'entries': entries, 'backup_root': backup_root}
    script = os.path.join(repo, 'publish-pipeline', 'scripts', 'publish_rules.ps1')
    if not os.path.isfile(script):
        shutil.rmtree(tmp, ignore_errors=True)
        shutil.rmtree(backup_root, ignore_errors=True)
        raise ReleaseError('找不到 publish_rules.ps1', 5)
    cmd = [powershell_exe(), '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
           '-ShareRoot', share_root, '-SourceRoot', tmp, '-Version', version,
           '-SourceRef', tag]
    log('   ' + ' '.join(cmd))
    rc = run_cmd(cmd, cwd=repo)
    if rc != 0:
        try:
            _restore_tree(backup if existed else None, rules_dir, existed)
        except OSError as e:
            log('   ⚠ 规则目录回退失败：%s' % e)
        shutil.rmtree(tmp, ignore_errors=True)
        shutil.rmtree(backup_root, ignore_errors=True)
        raise ReleaseError('规则清单发布失败（publish_rules.ps1 exit=%d）' % rc, 5)
    shutil.rmtree(tmp, ignore_errors=True)
    state['rules_published'] = True
    return state


def verify_rules(rules_state, version):
    """回读共享位 rules/manifest.json：版本必须等于发版号，逐件哈希必须等于 tag。"""
    rules_dir = rules_state['rules_dir']
    mf_path = os.path.join(rules_dir, 'manifest.json')
    try:
        with open(mf_path, encoding='utf-8-sig') as f:
            mf = json.load(f)
    except (OSError, ValueError) as e:
        raise ReleaseError('校验规则清单读不到：%s' % e, 6)
    if mf.get('channel') != 'rules':
        raise ReleaseError('rules manifest channel=%r，期望 rules' % mf.get('channel'), 6)
    if mf.get('version') != version:
        raise ReleaseError('rules manifest version=%r，与发版版本 %s 不一致'
                           % (mf.get('version'), version), 6)
    got = {}
    for e in mf.get('files') or []:
        rel = str(e.get('rel') or '').replace('\\', '/')
        got[rel] = str(e.get('sha256') or '').lower()
    want = {e['rel']: e['sha256'] for e in rules_state['entries']}
    if set(got) != set(want):
        raise ReleaseError('rules manifest 文件集合与 tag 名单不一致：多 %s，少 %s'
                           % (sorted(set(got) - set(want)), sorted(set(want) - set(got))), 6)
    for rel, sha in want.items():
        p = os.path.join(rules_dir, 'files', *rel.split('/'))
        if not os.path.isfile(p):
            raise ReleaseError('共享位缺规则文件：%s' % rel, 6)
        with open(p, 'rb') as fh:
            h = hashlib.sha256(fh.read()).hexdigest()
        if h != sha:
            raise ReleaseError('共享位规则文件 %s 与 tag 字节不一致' % rel, 6)
    return version


def share_latest(share_root):
    if not share_root:
        return None
    p = os.path.join(share_root, 'updates', 'LATEST.txt')
    try:
        with open(p, encoding='utf-8') as f:
            return f.read().strip() or None
    except OSError:
        return None


def max_known_version(repo, share_root=None):
    """全部已知来源的最大版本（含 VERSION.json 预留号）——取号与防降级比较的唯一实现。"""
    return gen_release.max_known_version(repo, share_root)


def pick_version(repo, explicit=None, share_root=None):
    """返回 (发版版本, 旧形态派生号)。规则（1208 全局序号版）：
    - 有上一枚 release tag 时，tag..HEAD 必须至少有一笔实质改动，否则拒绝（docs/chore 不发版）；
    - 发版号由 gen_release.next_new_version() 分配：日期＝发版当天，序号＝已发布最大序号 +1
      （若无现行号则从旧号迁移表的 migrationBaseSeq 起）。未消费的 VERSION.json 预留号会被沿用；
    - 显式 --version 只跳过「有无实质改动」判断，但仍然必须严格大于所有已发布产物，且不许同号。
    """
    released_max = gen_release.max_released_version(repo, share_root)
    tags = gen_release.list_release_tags(repo)
    last_tag = tags[-1] if tags else None

    allc, signal = gen_release.collect(repo)
    if signal is None:
        raise ReleaseError('git 不可用，无法派生版本', 2)
    derived = gen_release.derive_head(signal)

    if last_tag and not explicit:
        _, sig_since = gen_release.collect_between(repo, last_tag)
        if not sig_since:
            raise ReleaseError('自 %s 以来没有实质改动（docs/chore/记忆/台账不计信号）⇒ 不换号、不发版' % last_tag, 3)

    if explicit:
        version = explicit.strip()
        if not ver_tuple(version):
            raise ReleaseError('显式版本 %r 不是 <YYYY.MM.DD>.<N> 或旧 <YYYY.MM.DD>-r<N> 形态' % version, 3)
        if released_max and ver_tuple(version) <= ver_tuple(released_max):
            raise ReleaseError('显式版本 %s 不大于已发布最大版本 %s ⇒ 会降级/同号，拒绝'
                               % (version, released_max), 3)
    else:
        version = gen_release.next_new_version(repo, share_root=share_root)
        if released_max and ver_tuple(version) <= ver_tuple(released_max):
            raise ReleaseError('分配版本 %s 不大于已发布最大版本 %s（取号逻辑异常）'
                               % (version, released_max), 3)

    # tag 必须唯一；同号已存在就是「同号不同内容」，拒绝而不是覆盖
    if gen_release.release_tag_name(version) in list(tags):
        raise ReleaseError('release tag %s 已存在 ⇒ 同一版本不许重复打包'
                           % gen_release.release_tag_name(version), 3)
    # 同号包已存在也拒绝（号就是文件名，再打会就地覆盖）
    if os.path.exists(package_path(repo, version)):
        raise ReleaseError('同号包已存在：%s ⇒ 同一版本不许重复打包' % package_path(repo, version), 3)
    return version, derived


def dirty_signal_paths(repo):
    rc, out, err = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    if rc != 0:
        raise ReleaseError('读工作区状态失败：%s' % err, 2)
    paths = []
    for item in out.split('\0'):
        if not item:
            continue
        p = item[3:].replace('\\', '/') if len(item) > 3 else ''
        if not p:
            continue
        if p in ('publish-pipeline/VERSION.json', 'CHANGELOG.md'):
            continue  # 本命令会重写，不算漏提交
        if gen_release.is_signal_path(p):
            paths.append(p)
    return sorted(set(paths))


def ensure_release_commit(repo, version):
    """把 VERSION.json/CHANGELOG.md 冻结到 version 并提交（非信号 chore(release)）。
    返回 (pre_head, head, commit_created)。"""
    rc, pre_head, _ = git(repo, ['rev-parse', 'HEAD'])
    if rc != 0:
        raise ReleaseError('当前目录不是可用的 git 仓库', 2)
    ok = gen_release.release_write(repo, version=version, quiet=False)
    if not ok:
        raise ReleaseError('发版冻结写入失败（gen_release.release_write）', 4)
    rc, st, _ = git(repo, ['status', '--porcelain', '-z', '--', VER_FILE, CHANGELOG_FILE])
    if rc != 0:
        raise ReleaseError('读冻结文件状态失败', 4)
    changed = [x for x in st.split('\0') if x]
    if not changed:
        return pre_head, pre_head, False
    rc, _, err = git(repo, ['add', '--', VER_FILE, CHANGELOG_FILE])
    if rc != 0:
        raise ReleaseError('git add 冻结文件失败：%s' % err, 4)
    msg = 'chore(release): freeze version %s' % version
    rc, _, err = git(repo, ['-c', 'user.email=release@local', '-c', 'user.name=release',
                            '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg])
    if rc != 0:
        raise ReleaseError('提交发版冻结失败：%s' % err, 4)
    rc, head, _ = git(repo, ['rev-parse', 'HEAD'])
    rc2, names, _ = git(repo, ['show', '--name-only', '--pretty=format:', '-z', head])
    changed = {x.replace('\\', '/') for x in names.split('\0') if x}
    expected = {VER_FILE.replace('\\', '/'), CHANGELOG_FILE}
    if changed and changed != expected:
        raise ReleaseError('发版冻结提交混入了其它文件：%s' % sorted(changed), 4)
    return pre_head, head, True


def create_tag(repo, version, derived):
    tag = gen_release.release_tag_name(version)
    msg = 'release %s date=%s derived=%s' % (version, datetime.date.today().isoformat(), derived or '?')
    rc, _, err = git(repo, ['tag', '-a', tag, '-m', msg])
    if rc != 0:
        raise ReleaseError('创建 tag %s 失败：%s' % (tag, err), 3)
    rc, commit, _ = git(repo, ['rev-parse', tag + '^{commit}'])
    if rc != 0 or not commit:
        raise ReleaseError('解析 tag %s 失败' % tag, 3)
    return tag, commit


def powershell_exe():
    for exe in ('powershell', 'pwsh'):
        try:
            p = subprocess.run([exe, '-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'],
                               capture_output=True, text=True, timeout=30)
            if p.returncode == 0:
                return exe
        except (OSError, subprocess.SubprocessError):
            continue
    raise ReleaseError('找不到 powershell/pwsh，无法发布到共享位（可加 --no-publish）', 5)


def _child_env():
    """给子进程一份可用的 PowerShell 环境。

    PS 5.1 子进程若继承 pwsh 的 PSModulePath，会先命中 PS7 的
    Microsoft.PowerShell.Utility 而加载失败（Get-FileHash 变 CommandNotFoundException）；
    直接删掉又会让它回落到机器环境里同一条错路径。这里显式给 Windows PowerShell 的
    默认模块路径，发版脚本无论从 pwsh 还是 cmd 启动都能跑。
    """
    env = dict(os.environ)
    sysroot = env.get('SystemRoot') or r'C:\Windows'
    modules = [
        os.path.join(env.get('USERPROFILE') or '', 'Documents', 'WindowsPowerShell', 'Modules'),
        os.path.join(env.get('ProgramFiles') or r'C:\Program Files',
                     'WindowsPowerShell', 'Modules'),
        os.path.join(sysroot, 'system32', 'WindowsPowerShell', 'v1.0', 'Modules'),
    ]
    env['PSModulePath'] = os.pathsep.join(modules)
    return env


def run_cmd(cmd, cwd=None, timeout=900):
    p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True,
                       encoding='utf-8', errors='replace', timeout=timeout,
                       env=_child_env())
    if p.stdout:
        log(p.stdout.rstrip())
    if p.stderr:
        log(p.stderr.rstrip())
    return p.returncode


def build_package(repo, version, tag, allow_baseline_drift=False, baseline_drift_reason=''):
    script = os.path.join(repo, 'publish-pipeline', 'scripts', 'make_update_package.py')
    cmd = [sys.executable, '-X', 'utf8', script, '--from-tag', tag]
    if allow_baseline_drift:
        cmd.append('--allow-baseline-drift')
        if baseline_drift_reason:
            cmd += ['--baseline-drift-reason', baseline_drift_reason]
    log('   ' + ' '.join(cmd))
    rc = run_cmd(cmd, cwd=repo)
    if rc != 0:
        raise ReleaseError('从 tag 出包失败（make_update_package.py exit=%d）' % rc, 4)
    out = package_path(repo, version)
    if not os.path.isfile(out) or os.path.getsize(out) == 0:
        raise ReleaseError('出包后找不到非空包：%s' % out, 4)
    # 包内版本/锚点必须来自 tag（不是工作树）
    try:
        with zipfile.ZipFile(out) as z:
            v = json.loads(z.read('VERSION.json').decode('utf-8-sig')).get('version')
            kind = json.loads(z.read('package-kind.json').decode('utf-8-sig'))
    except (OSError, KeyError, ValueError, zipfile.BadZipFile) as e:
        raise ReleaseError('回读包内 VERSION/package-kind 失败：%s' % e, 4)
    if v != version:
        raise ReleaseError('包内 VERSION.json=%r，与 tag 版本 %s 不一致' % (v, version), 4)
    if kind.get('packageVersion') != version:
        raise ReleaseError('package-kind.packageVersion=%r，与版本 %s 不一致' % (kind.get('packageVersion'), version), 4)
    if not kind.get('gitHead'):
        raise ReleaseError('package-kind 缺 gitHead，无法追溯 tag 提交', 4)
    return out


def publish_package(repo, share_root, zip_path, version, keep):
    script = os.path.join(repo, 'publish-pipeline', 'scripts', 'publish_deploy_share.ps1')
    if not os.path.isfile(script):
        raise ReleaseError('找不到 publish_deploy_share.ps1', 5)
    upd = os.path.join(share_root, 'updates')
    latest_path = os.path.join(upd, 'LATEST.txt')
    old_exists = os.path.exists(latest_path)
    old_latest = None
    if old_exists:
        with open(latest_path, encoding='utf-8') as f:
            old_latest = f.read().strip()
    dest = os.path.join(upd, 'PublishCenter-update-%s.zip' % version)
    dest_existed = os.path.exists(dest)
    cmd = [powershell_exe(), '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
           '-ShareRoot', share_root, '-PackagePath', zip_path, '-Version', version,
           '-KeepUpdates', str(keep), '-PackageOnly', '-SkipWorkspaceVersionGate']
    log('   ' + ' '.join(cmd))
    rc = run_cmd(cmd, cwd=repo)
    state = {'share_root': share_root, 'zip': zip_path, 'version': version,
             'latest_path': latest_path, 'old_exists': old_exists, 'old_latest': old_latest,
             'dest': dest, 'dest_existed': dest_existed}
    if rc != 0:
        err = ReleaseError('发布到共享位失败（publish_deploy_share.ps1 exit=%d）' % rc, 5)
        err.pub_state = state   # 让上层能回退已被脚本写到一半的共享位状态
        raise err
    state['published'] = True
    return state


def verify_latest(pub, version, zip_path):
    latest_path = pub['latest_path']
    try:
        with open(latest_path, encoding='utf-8') as f:
            got = f.read().strip()
    except OSError as e:
        raise ReleaseError('校验 LATEST 读不到：%s' % e, 6)
    if got != version:
        raise ReleaseError('LATEST=%r，期望 %r' % (got, version), 6)
    share_zip = pub['dest']
    if not os.path.isfile(share_zip):
        raise ReleaseError('共享位没有包：%s' % share_zip, 6)
    h_local = hashlib.sha256(open(zip_path, 'rb').read()).hexdigest()
    h_share = hashlib.sha256(open(share_zip, 'rb').read()).hexdigest()
    if h_local != h_share:
        raise ReleaseError('共享位包字节与本地包不一致', 6)
    return got


def _atomic_write(path, text):
    tmp = path + '.tmp-%d' % os.getpid()
    with open(tmp, 'w', encoding='utf-8', newline='') as f:
        f.write(text)
    os.replace(tmp, path)


def rollback(state, keep_artifacts=False):
    log('↩ 回退中……')
    pub = state.get('pub')
    if pub:
        # 先恢复 LATEST：客户机只读它，恢复后即使包残留也不会被应用
        try:
            if pub.get('old_exists'):
                _atomic_write(pub['latest_path'], (pub.get('old_latest') or '') + '\n')
            elif os.path.exists(pub['latest_path']):
                os.remove(pub['latest_path'])
        except OSError as e:
            log('   ⚠ 恢复 LATEST 失败：%s' % e)
        if not pub.get('dest_existed') and os.path.exists(pub.get('dest', '')):
            try:
                os.remove(pub['dest'])
            except OSError as e:
                log('   ⚠ 移除共享位新包失败：%s' % e)
        for t in glob.glob(pub.get('dest', '') + '.tmp-*') + glob.glob(pub.get('latest_path', '') + '.tmp-*'):
            try:
                os.remove(t)
            except OSError:
                pass
    if state.get('tag_created'):
        rc, _, err = git(state['repo'], ['tag', '-d', state['tag']])
        if rc == 0:
            log('   已删除本地 tag %s' % state['tag'])
        else:
            log('   ⚠ 删除 tag %s 失败：%s' % (state['tag'], err))
    rules = state.get('rules')
    if rules:
        # 规则清单与包同属一次发版：包回退时清单也必须回到发版前，否则会出现
        # 「包是上一版、规则清单是新版本」的反向错配。
        try:
            _restore_tree(rules.get('rules_backup'), rules['rules_dir'],
                          rules.get('rules_dir_existed'))
            log('   已恢复共享位 rules 目录')
        except OSError as e:
            log('   ⚠ 恢复共享位 rules 目录失败：%s' % e)
        if rules.get('backup_root'):
            shutil.rmtree(rules['backup_root'], ignore_errors=True)
    specs = state.get('specs')
    if specs:
        # 同一条纪律：包回退时 specs 清单也必须回到发版前，不留「包是新的、specs 是旧的」。
        try:
            _restore_tree(specs.get('specs_backup'), specs['specs_dir'],
                          specs.get('specs_dir_existed'))
            log('   已恢复共享位 specs 目录')
        except OSError as e:
            log('   ⚠ 恢复共享位 specs 目录失败：%s' % e)
        if specs.get('backup_root'):
            shutil.rmtree(specs['backup_root'], ignore_errors=True)
    if state.get('zip') and not keep_artifacts and os.path.exists(state['zip']):
        try:
            os.remove(state['zip'])
            log('   已移除本地包 %s' % os.path.basename(state['zip']))
        except OSError as e:
            log('   ⚠ 移除本地包失败：%s' % e)
    if state.get('commit_created'):
        log('   发版冻结提交保留（非信号提交，不影响下次发版；如需丢弃可手动 git reset --soft %s）'
            % (state.get('pre_head') or '')[:12])
    log('↩ 回退完成')


class ReleaseLock:
    def __init__(self, repo):
        self.path = os.path.join(repo, LOCK_REL)

    def __enter__(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        try:
            fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            try:
                age = time.time() - os.path.getmtime(self.path)
            except OSError:
                age = 0
            if age > 7200:
                try:
                    os.remove(self.path)
                except OSError:
                    pass
                fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            else:
                raise ReleaseError('另一个发版进程持有锁：%s（%d 分钟前；确认无进程后可删）'
                                   % (self.path, int(age // 60)), 7)
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write('pid=%d\nat=%s\n' % (os.getpid(), datetime.datetime.now().isoformat()))
        return self

    def __exit__(self, *exc):
        try:
            os.remove(self.path)
        except OSError:
            pass


def release(repo, share_root, keep=3, explicit=None, no_publish=False, dry_run=False,
            allow_dirty=False, allow_baseline_drift=False, baseline_drift_reason='',
            keep_artifacts=False, fail_step=None):
    t0 = time.time()
    times = []
    state = {'repo': repo, 'tag_created': False, 'commit_created': False,
             'zip': None, 'pub': None, 'rules': None, 'specs': None}
    global _ACTIVE_STATE
    _ACTIVE_STATE = state

    def mark(name, t):
        dt = time.time() - t
        times.append((name, dt))
        log('   ⏱ %s = %.2fs' % (name, dt))

    log('== 发版四步一条命令 ==')
    log('仓库: %s' % repo)
    log('共享位: %s' % (share_root if not no_publish else '(不发布)'))

    with ReleaseLock(repo):
        # [0] 预检
        t = time.time()
        dirty = dirty_signal_paths(repo)
        if dirty and not allow_dirty:
            raise ReleaseError('工作区有未提交的实质改动，tag 会漏掉它们：\n   ' + '\n   '.join(dirty[:20])
                               + '\n先提交，或明确加 --allow-dirty。', 2)
        if dirty:
            log('⚠ --allow-dirty：以下未提交改动不会进入 tag：%s' % ', '.join(dirty[:10]))
        version, derived = pick_version(repo, explicit, share_root)
        log('发版版本: %s（HEAD 派生 %s）' % (version, derived or '?'))
        if dry_run:
            log('--dry-run：只打印计划，不创建 tag/包/共享位文件')
            mark('预检', t)
            _ACTIVE_STATE = None
            return 0
        mark('预检', t)

        # [1] 冻结版本并打 tag
        t = time.time()
        pre_head, release_commit, commit_created = ensure_release_commit(repo, version)
        state['pre_head'] = pre_head
        state['commit_created'] = commit_created
        if fail_step == 'tag':
            raise ReleaseError('测试注入：tag 步骤失败', 3)
        tag, tag_commit = create_tag(repo, version, derived)
        state['tag'] = tag
        state['tag_created'] = True
        log('[1] tag %s → %s' % (tag, tag_commit[:12]))
        mark('打 tag', t)

        # [2] 从 tag 出包（冻结窗口：内容只来自 tag）
        t = time.time()
        if fail_step == 'build':
            raise ReleaseError('测试注入：出包步骤失败', 4)
        zip_path = build_package(repo, version, tag, allow_baseline_drift, baseline_drift_reason)
        state['zip'] = zip_path
        log('[2] 出包 %s（%.1f KB）' % (zip_path, os.path.getsize(zip_path) / 1024))
        mark('出包', t)

        # [3] 发布到共享位
        t = time.time()
        if not no_publish:
            if not share_root:
                raise ReleaseError('未给 --share-root 且未加 --no-publish', 5)
            os.makedirs(os.path.join(share_root, 'updates'), exist_ok=True)
            try:
                pub = publish_package(repo, share_root, zip_path, version, keep)
            except ReleaseError as e:
                if getattr(e, 'pub_state', None):
                    state['pub'] = e.pub_state
                raise
            state['pub'] = pub
            if fail_step == 'publish':
                raise ReleaseError('测试注入：发布步骤失败', 5)
            log('[3] 已发布到共享位 %s' % share_root)

            # [3b] 规则清单与包同号、同 tag（1207）：包是 r38 而规则清单停在 11-17
            # 会让客户机拉回旧任务书，所以两件事必须在同一次发版里完成。
            rules_state = publish_rules_bundle(repo, share_root, tag, version)
            state['rules'] = rules_state
            log('[3b] 规则清单已发布：version=%s，%d 个文件（取自 %s）'
                % (version, len(rules_state['entries']), tag))

            # [3c] specs 清单与包同号、同 tag（1208）：AGENTS.md + 规范册停在旧版会让
            # 客户机报「包内文件对、共享位 specs 旧」的差异，且 04:20/05:40 两条拉取都中招。
            specs_state = publish_specs_bundle(repo, share_root, tag, version)
            state['specs'] = specs_state
            log('[3c] specs 清单已发布：version=%s，%d 个文件（取自 %s）'
                % (version, len(specs_state['entries']), tag))
        else:
            log('[3] --no-publish：跳过共享位发布')
        mark('发布', t)

        # [4] 校验 LATEST
        t = time.time()
        if not no_publish:
            latest = verify_latest(state['pub'], version, zip_path)
            verify_rules(state['rules'], version)
            verify_specs(state['specs'], version)
            if fail_step == 'verify':
                raise ReleaseError('测试注入：LATEST 校验失败', 6)
            log('[4] LATEST 校验通过：%s；rules/specs 清单同号（%s）' % (latest, version))
        else:
            log('[4] --no-publish：跳过 LATEST 校验')
        mark('校验', t)

        # [5] 追加发版单一清单（1208）：记录这次发版产出了什么，供 who_is_current.js 打表、
        #     selfcheck「1bj」判「VERSION.json 最新一条 ↔ 包在盘上」。清单写失败不回退本次产物，
        #     但必须把原因打出来——静默少一条记录正是这份清单要消灭的形态。
        try:
            entry = append_release_ledger(
                repo, version, tag, zip_path,
                share_root=None if no_publish else share_root,
                share_zip=state['pub']['dest'] if state.get('pub') else None,
                published=bool(state.get('pub')))
            log('[5] 发版清单已追加：%s（更新包 %s）'
                % (version, (entry.get('updatePackage') or {}).get('name') or '缺失'))
        except Exception as e:
            log('⚠ 发版清单追加失败（不影响本次发版产物）：%s' % e)

        total = time.time() - t0
        log('')
        log('✅ 发版完成：%s' % version)
        log('   tag=%s  commit=%s' % (tag, tag_commit[:12]))
        log('   包=%s' % zip_path)
        if not no_publish:
            log('   共享位 LATEST=%s' % version)
            if state.get('rules') and state['rules'].get('backup_root'):
                shutil.rmtree(state['rules']['backup_root'], ignore_errors=True)
            if state.get('specs') and state['specs'].get('backup_root'):
                shutil.rmtree(state['specs']['backup_root'], ignore_errors=True)
        log('   耗时：%.2fs（%s）' % (total, '，'.join('%s %.2fs' % x for x in times)))
        _ACTIVE_STATE = None
        return 0


# ────────────────────────────── 端到端自测 ──────────────────────────────
def _write(path, text, binary=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if binary:
        with open(path, 'wb') as f:
            f.write(text)
    else:
        with open(path, 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)


def _mk_fixture(base, share):
    repo = os.path.join(base, 'repo')
    shutil.copytree(HERE, os.path.join(repo, 'publish-pipeline', 'scripts'),
                    ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    # 最小 payload（make_update_package 的真实白名单要求）
    _write(os.path.join(repo, 'publish-pipeline', 'index.js'), '// tag-v1\n')
    _write(os.path.join(repo, 'publish-pipeline', 'config.json'), '{}\n')
    _write(os.path.join(repo, 'publish-pipeline', 'package.json'), '{}\n')
    _write(os.path.join(repo, 'publish-pipeline', 'VERSION.json'),
           json.dumps({'version': '2026.12.06-r1', 'date': '2026-12-06'}) + '\n')
    _write(os.path.join(repo, 'publish-pipeline', 'README.md'), '# fixture\n')
    # 1207: 包根 更新说明.md 的唯一正本是 publish-pipeline/更新说明.md（含 {{VERSION}} 占位符）
    _write(os.path.join(repo, 'publish-pipeline', '更新说明.md'), '# 更新说明 {{VERSION}}\n')
    _write(os.path.join(repo, 'publish-pipeline', 'start-auth-manager.bat'), '@echo off\n')
    _write(os.path.join(repo, 'publish-pipeline', 'stop-auth-manager.bat'), '@echo off\n')
    _write(os.path.join(repo, 'publish-pipeline', 'rules', 'platform-rules.json'), '{}\n')
    _write(os.path.join(repo, 'publish-pipeline', 'rules-bundle.json'),
           json.dumps({'files': ['publish-pipeline/rules/platform-rules.json']}) + '\n')
    _write(os.path.join(repo, 'publish-pipeline', 'specs-bundle.json'),
           json.dumps({'channel': 'specs', 'include': ['AGENTS.md', '规范/*.md'],
                       'excludeRoster': 'publish-pipeline/rules-bundle.json',
                       'minFiles': 2}) + '\n')
    _write(os.path.join(repo, 'publish-pipeline', 'scripts', 'platform_rules.py'), '# fixture\n')
    _write(os.path.join(repo, 'publish-pipeline', 'scripts', 'md2batch.py'), '# fixture\n')
    _write(os.path.join(repo, 'publish-pipeline', 'scripts', 'docscan.py'), '# fixture\n')
    _write(os.path.join(repo, '规范', 'fixture-rule.md'), '# rule\n')
    _write(os.path.join(repo, 'AGENTS.md'), '# AGENTS fixture\n')
    _write(os.path.join(repo, '恢复环境.bat'), '@echo off\n')
    _write(os.path.join(repo, 'runtime', 'selfcheck.js'), '// gate\n')
    _write(os.path.join(repo, 'runtime', 'setup-env.ps1'), '# env\n')
    _write(os.path.join(repo, '工具脚本', 'check_draft_spec.py'), '# fixture\n')
    _write(os.path.join(repo, '.workbuddy', 'skills', 'fixture', 'SKILL.md'), '# skill\n')
    git(repo, ['init', '-q'])
    git(repo, ['config', 'user.email', 't@t'])
    git(repo, ['config', 'user.name', 'T'])
    git(repo, ['add', '-A'])
    rc, _, err = git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'feat: seed'])
    if rc != 0:
        raise ReleaseError('fixture commit 失败：%s' % err)
    return repo


def _run_release(repo, share, extra=None):
    cmd = [sys.executable, '-X', 'utf8', os.path.join(HERE, 'release_pipeline.py'),
           '--repo', repo, '--share-root', share, '--allow-baseline-drift'] + (extra or [])
    p = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=900)
    return p.returncode, (p.stdout or '') + (p.stderr or '')


def selftest():
    checks = []
    base = tempfile.mkdtemp(prefix='release-pipeline-selftest-')
    share = os.path.join(base, 'share')
    try:
        repo = _mk_fixture(base, share)
        rc, out = _run_release(repo, share)
        checks.append(('正常发版退出 0', rc == 0, out[-400:] if rc else 'ok'))
        ver = read_version(repo)
        tag = gen_release.release_tag_name(ver)
        rc, tag_out, _ = git(repo, ['rev-parse', '--verify', tag + '^{commit}'])
        checks.append(('release tag 已创建', rc == 0 and bool(tag_out), tag))
        zip_path = package_path(repo, ver)
        checks.append(('本地包已产出', os.path.isfile(zip_path), zip_path))
        checks.append(('共享位 LATEST = 发版版本', share_latest(share) == ver, share_latest(share)))
        with zipfile.ZipFile(zip_path) as z:
            zv = json.loads(z.read('VERSION.json').decode('utf-8-sig')).get('version')
            zakind = json.loads(z.read('package-kind.json').decode('utf-8-sig'))
        checks.append(('包内 VERSION.json 取自 tag', zv == ver, zv))
        checks.append(('package-kind.gitHead = tag 提交', zakind.get('gitHead') == tag_out, zakind.get('gitHead')))
        checks.append(('package-kind.packageSource 指向 tag', zakind.get('packageSource') == 'tag:' + tag,
                       zakind.get('packageSource')))

        # 1208：发版成功必须追加一条单一清单记录（version/tag/包 sha 三项对得上）。
        try:
            led = load_release_ledger(repo)
            le = led['entries'][-1] if led['entries'] else {}
        except Exception as e:
            led, le = {}, {}
            checks.append(('发版清单可读', False, e))
        with open(zip_path, 'rb') as zf:
            zip_sha = hashlib.sha256(zf.read()).hexdigest()
        checks.append(('发版清单已追加且 version/tag/sha 一致',
                       le.get('version') == ver and le.get('tag') == tag
                       and (le.get('updatePackage') or {}).get('sha256') == zip_sha,
                       '%s / %s' % (le.get('version'), (le.get('updatePackage') or {}).get('sha256'))))

        # 1207：规则清单必须与包同号、同 tag。包是 r38 而清单停在 11-17 会让客户机把
        # 包内新任务书拉回旧版，所以这里把「版本一致」和「内容来自 tag」都钉成断言。
        rmf = None
        try:
            with open(os.path.join(share, 'rules', 'manifest.json'), encoding='utf-8-sig') as f:
                rmf = json.load(f)
        except (OSError, ValueError):
            pass
        checks.append(('共享位 rules 清单版本 = 发版版本', bool(rmf) and rmf.get('version') == ver,
                       rmf.get('version') if rmf else 'missing'))
        checks.append(('rules 清单 channel=rules', bool(rmf) and rmf.get('channel') == 'rules',
                       rmf.get('channel') if rmf else 'missing'))
        rel_rule = 'publish-pipeline/rules/platform-rules.json'
        _, tag_rule_body, _ = git(repo, ['show', tag + ':' + rel_rule])
        share_rule_body = None
        try:
            with open(os.path.join(share, 'rules', 'files', *rel_rule.split('/')),
                      encoding='utf-8-sig') as f:
                share_rule_body = f.read()
        except OSError:
            pass
        checks.append(('rules 清单内容取自 tag', share_rule_body is not None
                       and share_rule_body.strip() == tag_rule_body.strip(),
                       (share_rule_body or '')[:60] + ' != ' + tag_rule_body[:60]))

        # 1208：specs 清单必须与包同号、同 tag，内容只来自 tag（AGENTS.md + 规范册）
        try:
            smeta, sentries = _read_specs_manifest(os.path.join(share, 'specs', 'manifest.txt'))
        except (OSError, ValueError) as e:
            smeta, sentries = {}, []
            checks.append(('共享位 specs 清单可读', False, e))
        checks.append(('共享位 specs 清单版本 = 发版版本', smeta.get('version') == ver,
                       smeta.get('version') or 'missing'))
        checks.append(('specs 清单 sourceRef = tag', smeta.get('sourceRef') == tag,
                       smeta.get('sourceRef') or 'missing'))
        want_specs = {'AGENTS.md', '规范/fixture-rule.md'}
        checks.append(('specs 文件集合 = tag 名单（rules 名册剔除）',
                       {e['rel'] for e in sentries} == want_specs,
                       sorted(e['rel'] for e in sentries)))
        _, tag_agents, _ = git(repo, ['show', tag + ':AGENTS.md'])
        share_agents = None
        try:
            with open(os.path.join(share, 'specs', 'AGENTS.md'), encoding='utf-8-sig') as f:
                share_agents = f.read()
        except OSError:
            pass
        checks.append(('specs 清单内容取自 tag', share_agents is not None
                       and share_agents.strip() == tag_agents.strip(),
                       (share_agents or '')[:60] + ' != ' + tag_agents[:60]))

        # publish_rules.ps1 -SourceRoot：内容必须来自给定快照，不是工作树
        src_root = os.path.join(base, 'rules-src')
        _write(os.path.join(src_root, 'publish-pipeline', 'rules-bundle.json'),
               json.dumps({'files': ['AGENTS.md']}) + '\n')
        _write(os.path.join(src_root, 'publish-pipeline', 'VERSION.json'),
               json.dumps({'version': '2026.12.07-r77'}) + '\n')
        _write(os.path.join(src_root, 'AGENTS.md'), '# from snapshot\n')
        share2 = os.path.join(base, 'share2')
        p = subprocess.run([powershell_exe(), '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
                            os.path.join(repo, 'publish-pipeline', 'scripts', 'publish_rules.ps1'),
                            '-ShareRoot', share2, '-SourceRoot', src_root,
                            '-Version', '2026.12.07-r77', '-SourceRef', 'tag:fixture'],
                           capture_output=True, text=True, encoding='utf-8', errors='replace',
                           timeout=300, env=_child_env())
        mf2 = None
        try:
            with open(os.path.join(share2, 'rules', 'manifest.json'), encoding='utf-8-sig') as f:
                mf2 = json.load(f)
        except (OSError, ValueError):
            pass
        body2 = ''
        try:
            with open(os.path.join(share2, 'rules', 'files', 'AGENTS.md'), encoding='utf-8-sig') as f:
                body2 = f.read().strip()
        except OSError:
            pass
        checks.append(('publish_rules -SourceRoot 内容取自快照',
                       p.returncode == 0 and mf2 and mf2.get('version') == '2026.12.07-r77'
                       and mf2.get('sourceRef') == 'tag:fixture' and body2 == '# from snapshot',
                       ((p.stdout or '') + (p.stderr or ''))[-300:]))

        # 客户机 apply 兼容：verify-only 应通过
        target = os.path.join(base, 'target')
        _write(os.path.join(target, 'publish-pipeline', 'VERSION.json'),
               json.dumps({'version': '2026.12.06-r0', 'date': '2026-12-06'}) + '\n')
        p = subprocess.run([sys.executable, '-X', 'utf8',
                            os.path.join(repo, 'publish-pipeline', 'scripts', 'apply_update_package.py'),
                            zip_path, '--verify-only', '--force', '--workspace', target],
                           capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=300)
        checks.append(('客户机 apply_update_package.py --verify-only 通过', p.returncode == 0,
                       ((p.stdout or '') + (p.stderr or ''))[-300:]))

        # 同版本重复出包必须被拒
        p = subprocess.run([sys.executable, '-X', 'utf8',
                            os.path.join(repo, 'publish-pipeline', 'scripts', 'make_update_package.py'),
                            '--from-tag', tag, '--allow-baseline-drift'],
                           capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=300)
        checks.append(('同一版本重复打包被拒（exit=6）', p.returncode == 6, p.returncode))

        # tag 后提交不影响旧包内容
        old_index = None
        with zipfile.ZipFile(zip_path) as z:
            old_index = z.read('index.js')
        _write(os.path.join(repo, 'publish-pipeline', 'index.js'), '// tag-v2\n')
        rc, _, err = git(repo, ['add', '-A'])
        rc, _, err = git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'feat: after tag'])
        checks.append(('tag 后提交成功（用于冻结验证）', rc == 0, err))
        with zipfile.ZipFile(zip_path) as z:
            still_old = z.read('index.js')
        rc, shown, _ = git(repo, ['show', tag + ':publish-pipeline/index.js'])
        checks.append(('tag 后提交不影响已出包内容', still_old == old_index and still_old.decode().strip() == shown.strip(),
                       (still_old, shown)))
        # tag 后再加一册规范：共享位 specs 仍应是 tag 那一刻的内容，不能被工作树污染
        _write(os.path.join(repo, '规范', 'after-tag.md'), '# after tag\n')
        git(repo, ['add', '-A'])
        git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'docs(rules): after-tag book'])
        checks.append(('tag 后新增规范册不进旧 specs 清单',
                       not os.path.exists(os.path.join(share, 'specs', 'after-tag.md')),
                       'after-tag.md 出现在共享位'))
        rc2, out2 = _run_release(repo, share)
        checks.append(('tag 后新提交可发下一号', rc2 == 0, out2[-300:] if rc2 else 'ok'))
        ver2 = read_version(repo)
        checks.append(('下一号严格大于上一号', ver_tuple(ver2) > ver_tuple(ver), (ver, ver2)))
        rmf2 = None
        try:
            with open(os.path.join(share, 'rules', 'manifest.json'), encoding='utf-8-sig') as f:
                rmf2 = json.load(f)
        except (OSError, ValueError):
            pass
        checks.append(('第二次发版后 rules 清单同步换号', bool(rmf2) and rmf2.get('version') == ver2,
                       rmf2.get('version') if rmf2 else 'missing'))
        smf2 = None
        try:
            smeta2, _ = _read_specs_manifest(os.path.join(share, 'specs', 'manifest.txt'))
            smf2 = smeta2.get('version')
        except (OSError, ValueError):
            pass
        checks.append(('第二次发版后 specs 清单同步换号', smf2 == ver2, smf2 or 'missing'))

        # docs/chore 提交不换号、不发版（放在两次成功发版之后、失败注入之前）
        _write(os.path.join(repo, '.workbuddy', 'memory', 'MEMORY.md'), '- memory\n')
        git(repo, ['add', '-A'])
        git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'docs(memory): 记忆日志'])
        rc5, out5 = _run_release(repo, share)
        checks.append(('docs/记忆提交不换号（发版被拒）', rc5 != 0 and '没有实质改动' in out5, out5[-300:]))

        # 失败回退：出包失败 → tag 删除；发布后失败 → LATEST 恢复、共享位新包移除
        _write(os.path.join(repo, 'publish-pipeline', 'index.js'), '// tag-v3\n')
        git(repo, ['add', '-A'])
        git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'feat: third'])
        rc3, out3 = _run_release(repo, share, ['--simulate-fail-step', 'build'])
        tag3 = gen_release.release_tag_name(read_version(repo))
        rc_tag3, _, _ = git(repo, ['rev-parse', '--verify', tag3])
        checks.append(('出包失败 → 新 tag 被回退', rc3 != 0 and rc_tag3 != 0, out3[-300:]))

        _write(os.path.join(repo, 'publish-pipeline', 'index.js'), '// tag-v4\n')
        git(repo, ['add', '-A'])
        git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'feat: fourth'])
        rc4, out4 = _run_release(repo, share, ['--simulate-fail-step', 'publish'])
        tag4 = gen_release.release_tag_name(read_version(repo))
        rc_tag4, _, _ = git(repo, ['rev-parse', '--verify', tag4])
        checks.append(('发布后失败 → 新 tag 被回退', rc4 != 0 and rc_tag4 != 0, out4[-300:]))
        checks.append(('发布后失败 → LATEST 恢复为上一版', share_latest(share) == ver2, share_latest(share)))

        # 校验步骤失败：包已发布、LATEST 已写，回退必须恢复到上一版
        _write(os.path.join(repo, 'publish-pipeline', 'index.js'), '// tag-v5\n')
        git(repo, ['add', '-A'])
        git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'feat: fifth'])
        rc6, out6 = _run_release(repo, share, ['--simulate-fail-step', 'verify'])
        tag6 = gen_release.release_tag_name(read_version(repo))
        rc_tag6, _, _ = git(repo, ['rev-parse', '--verify', tag6])
        checks.append(('LATEST 校验失败 → 新 tag 被回退', rc6 != 0 and rc_tag6 != 0, out6[-300:]))
        checks.append(('LATEST 校验失败 → LATEST 恢复为上一版', share_latest(share) == ver2, share_latest(share)))
        rmf3 = None
        try:
            with open(os.path.join(share, 'rules', 'manifest.json'), encoding='utf-8-sig') as f:
                rmf3 = json.load(f)
        except (OSError, ValueError):
            pass
        checks.append(('LATEST 校验失败 → rules 清单也恢复到上一版',
                       bool(rmf3) and rmf3.get('version') == ver2,
                       rmf3.get('version') if rmf3 else 'missing'))
        smf3 = None
        try:
            smeta3, _ = _read_specs_manifest(os.path.join(share, 'specs', 'manifest.txt'))
            smf3 = smeta3.get('version')
        except (OSError, ValueError):
            pass
        checks.append(('LATEST 校验失败 → specs 清单也恢复到上一版', smf3 == ver2, smf3 or 'missing'))

        # tag 步骤失败：不应留下 tag 与包
        _write(os.path.join(repo, 'publish-pipeline', 'index.js'), '// tag-v6\n')
        git(repo, ['add', '-A'])
        git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'feat: sixth'])
        rc7, out7 = _run_release(repo, share, ['--simulate-fail-step', 'tag'])
        tag7 = gen_release.release_tag_name(read_version(repo))
        rc_tag7, _, _ = git(repo, ['rev-parse', '--verify', tag7])
        checks.append(('tag 步骤失败 → 无 tag、无包', rc7 != 0 and rc_tag7 != 0
                       and not os.path.exists(package_path(repo, read_version(repo))), out7[-300:]))

    except Exception as e:
        checks.append(('自测异常', False, '%s: %s' % (type(e).__name__, e)))
    finally:
        shutil.rmtree(base, ignore_errors=True)

    ok = 0
    for name, passed, detail in checks:
        log('  %s %s%s' % ('✅' if passed else '❌', name, '' if passed else ('  —— ' + str(detail)[:300])))
        ok += 1 if passed else 0
    log('\n发布管线自测 %d/%d' % (ok, len(checks)))
    return 0 if ok == len(checks) else 1


def _needs_rollback():
    s = _ACTIVE_STATE
    return bool(s and (s.get('tag_created') or s.get('pub') or s.get('zip')
                       or s.get('rules') or s.get('specs')))


def main(argv=None):
    global _ACTIVE_STATE
    ap = argparse.ArgumentParser(description='发版四步一条命令：tag → 出包 → 发布 → 校验 LATEST')
    ap.add_argument('--repo', default=WS_DEFAULT)
    ap.add_argument('--share-root', default=r'D:/path/to/ops-share\deploy')
    ap.add_argument('--keep', type=int, default=3)
    ap.add_argument('--version', default='', help='显式发版版本（默认按 HEAD 派生并保证单调递增）')
    ap.add_argument('--no-publish', action='store_true', help='只打 tag 与出包，不推共享位')
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--allow-dirty', action='store_true')
    ap.add_argument('--allow-baseline-drift', action='store_true')
    ap.add_argument('--baseline-drift-reason', default='',
                    help='基线漂移放行理由（写进包内 MANIFEST 与 package-kind，须带判定结论和证据路径）')
    ap.add_argument('--keep-artifacts', action='store_true', help='失败时保留本地包取证（默认移除）')
    ap.add_argument('--selftest', action='store_true')
    ap.add_argument('--simulate-fail-step', default='', help=argparse.SUPPRESS)  # 测试注入
    a = ap.parse_args(argv)
    if a.selftest:
        return selftest()
    repo = os.path.abspath(a.repo)
    try:
        return release(repo, a.share_root, keep=a.keep, explicit=a.version or None,
                       no_publish=a.no_publish, dry_run=a.dry_run, allow_dirty=a.allow_dirty,
                       allow_baseline_drift=a.allow_baseline_drift,
                       baseline_drift_reason=a.baseline_drift_reason,
                       keep_artifacts=a.keep_artifacts,
                       fail_step=a.simulate_fail_step or None)
    except ReleaseError as e:
        log('❌ ' + str(e))
        if _needs_rollback():
            rollback(_ACTIVE_STATE, keep_artifacts=a.keep_artifacts)
        _ACTIVE_STATE = None
        return e.code
    except Exception as e:
        log('❌ 未预期错误：%s: %s' % (type(e).__name__, e))
        if _needs_rollback():
            rollback(_ACTIVE_STATE, keep_artifacts=a.keep_artifacts)
        _ACTIVE_STATE = None
        return 1


if __name__ == '__main__':
    sys.exit(main())
