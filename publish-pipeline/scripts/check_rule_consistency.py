#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""check_rule_consistency.py —— 客户机「通用规则是否同步」的就绪校验（1207 定）。

口径（用户 1207 补充）：**客户机不追版本号**。版本号只用于公司机追溯与包自洽；
客户机只看一件事——任务书、prompt、规范册等通用规则文件与公司机是否一致。
一致＝同步完成；不一致就报出具体是哪些文件有差异，不再报「包落后几个版本」。

比什么：
  1) <ShareRoot>\rules\manifest.json（publish_rules.ps1 产出；任务书/prompt/通用规则）
  2) <ShareRoot>\specs\manifest.txt（publish_specs.ps1 产出，发版时版本号＝发版号；AGENTS.md + 规范册）
  内容层（产物库/知识库）不在「通用规则」范围，跳过。

用法（客户机）：
  runtime\python\python.exe publish-pipeline\scripts\check_rule_consistency.py
  ... --url http://203.0.113.10:8443 --token-file D:\wbops\channel-token.txt
  ... --workspace <工作空间根> --write-state <工作空间根>\_rules\rules-state.json
  ... --write-inventory <工作空间根>\_rules\file-inventory.json
      顺带写更新包白名单的完整 rel→sha256 清单（1208 差异包基线，wb_up 回传给公司机）
  ... --json

退出码：0 一致 / 1 有差异或缺失 / 2 拿不到清单（不是通过）。
"""
import argparse
import datetime
import hashlib
import json
import os
import sys
import tempfile
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
WS_DEFAULT = os.path.dirname(os.path.dirname(HERE))
SPECS_RULE_PREFIXES = ('AGENTS.md', '规范/')


def _log(msg=''):
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    print(msg, flush=True)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def _read_url(url, token):
    req = urllib.request.Request(url, headers={'x-wb-token': token})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def _token_from(machine_token_file, token_file):
    if machine_token_file and os.path.isfile(machine_token_file):
        with open(machine_token_file, encoding='utf-8-sig') as f:
            t = f.read().strip()
        if not t:
            raise ValueError('机器令牌文件为空：%s' % machine_token_file)
        return t
    if token_file and os.path.isfile(token_file):
        with open(token_file, encoding='utf-8-sig') as f:
            t = f.read().strip()
        if not t:
            raise ValueError('令牌文件为空：%s' % token_file)
        return t
    raise ValueError('找不到令牌文件（--machine-token-file / --token-file）')


def load_rules_manifest(path):
    with open(path, encoding='utf-8-sig') as f:
        obj = json.load(f)
    entries = []
    for e in obj.get('files') or []:
        if isinstance(e, dict) and e.get('rel') and e.get('sha256'):
            entries.append({'rel': str(e['rel']).replace('\\', '/'),
                            'sha256': str(e['sha256']).lower(),
                            'source': 'rules'})
    return entries, {'channel': obj.get('channel'), 'version': obj.get('version'),
                     'builtAt': obj.get('builtAt')}


def load_specs_manifest(path):
    entries = []
    meta = {}
    with open(path, encoding='utf-8-sig') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            if line.startswith('# specs-manifest'):
                for tok in line[len('# specs-manifest'):].split():
                    if '=' in tok:
                        k, v = tok.split('=', 1)
                        meta[k] = v
                continue
            if '|' not in line:
                continue
            parts = line.split('|')
            if len(parts) < 2:
                continue
            key = parts[0].replace('\\', '/')
            if not any(key == p or key.startswith(p) for p in SPECS_RULE_PREFIXES):
                continue
            entries.append({'rel': key, 'sha256': parts[1].lower(), 'source': 'specs'})
    return entries, meta


def compare(workspace, entries):
    by_rel = {}
    conflicts = []
    for e in entries:
        rel = e['rel']
        if rel in by_rel:
            if by_rel[rel]['sha256'] != e['sha256']:
                conflicts.append({'rel': rel, 'rules': by_rel[rel]['sha256'],
                                  'specs': e['sha256']})
            continue
        by_rel[rel] = e
    differing, missing, ok = [], [], 0
    for rel, e in sorted(by_rel.items()):
        p = os.path.join(workspace, rel.replace('/', os.sep))
        if not os.path.isfile(p):
            missing.append({'rel': rel, 'expected': e['sha256']})
            continue
        actual = sha256_file(p)
        if actual != e['sha256']:
            differing.append({'rel': rel, 'expected': e['sha256'], 'actual': actual})
        else:
            ok += 1
    return {
        'total': len(by_rel),
        'ok': ok,
        'differing': differing,
        'missing': missing,
        'conflicts': conflicts,
        'consistent': not differing and not missing and not conflicts,
    }


def write_state(path, result, source):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    data = {
        'at': datetime.datetime.now().astimezone().isoformat(timespec='seconds'),
        'source': source,
        'total': result['total'],
        'ok': result['ok'],
        'consistent': result['consistent'],
        'differing': result['differing'],
        'missing': result['missing'],
        'conflicts': result['conflicts'],
    }
    tmp = path + '.tmp-%d' % os.getpid()
    with open(tmp, 'w', encoding='utf-8', newline='') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write('\n')
    os.replace(tmp, path)
    return data


def build_file_inventory(workspace):
    """更新包白名单的完整 rel→sha256 清单（差异包基线的正本，1208）。

    白名单与路径映射直接复用 make_update_package（唯一来源），这里只负责逐件算 hash。
    版本号取本机 publish-pipeline/VERSION.json——apply 装的包会把它写成包版本，
    公司机据此把基线对上 release tag。版本读不到就留空：公司机见空版本会退回全量。
    """
    import contextlib
    HERE_SCRIPTS = HERE
    if HERE_SCRIPTS not in sys.path:
        sys.path.insert(0, HERE_SCRIPTS)
    import make_update_package as MUP

    ws = os.path.abspath(workspace)
    version = None
    try:
        with open(os.path.join(ws, 'publish-pipeline', 'VERSION.json'), encoding='utf-8-sig') as f:
            version = str((json.load(f) or {}).get('version') or '').strip() or None
    except Exception:
        version = None

    old_root = MUP.ROOT
    files = {}
    unreadable = []
    try:
        MUP.ROOT = os.path.join(ws, 'publish-pipeline')
        with contextlib.redirect_stdout(sys.stderr):
            rels = MUP.collect()
        for rel in rels:
            try:
                files[str(rel).replace('\\', '/')] = sha256_file(MUP.payload_source(rel))
            except OSError:
                unreadable.append(rel)
    finally:
        MUP.ROOT = old_root
    return {
        'schema': 1,
        'kind': 'publishcenter-file-inventory',
        'at': datetime.datetime.now().astimezone().isoformat(timespec='seconds'),
        'machine': (os.environ.get('COMPUTERNAME') or '').lower(),
        'packageVersion': version,
        'source': ws,
        'fileCount': len(files),
        'unreadable': unreadable,
        'files': files,
    }


def write_inventory(path, inventory):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + '.tmp-%d' % os.getpid()
    with open(tmp, 'w', encoding='utf-8', newline='') as f:
        json.dump(inventory, f, ensure_ascii=False, indent=2, sort_keys=True)
        f.write('\n')
    os.replace(tmp, path)
    return inventory


def collect_entries(args):
    """按优先级取清单：显式文件 > --share-root > --url。返回 (entries, source_desc, meta)。"""
    rules_path = args.manifest
    specs_path = args.specs_manifest
    if args.share_root:
        rules_path = rules_path or os.path.join(args.share_root, 'rules', 'manifest.json')
        specs_path = specs_path or os.path.join(args.share_root, 'specs', 'manifest.txt')
    entries = []
    meta = {}
    sources = []
    if rules_path and os.path.isfile(rules_path):
        e, m = load_rules_manifest(rules_path)
        entries += e
        meta['rules'] = m
        sources.append(rules_path)
    if specs_path and os.path.isfile(specs_path):
        e, sm = load_specs_manifest(specs_path)
        entries += e
        meta['specs'] = sm
        sources.append(specs_path)
    if entries:
        return entries, '; '.join(sources), meta
    if not args.url:
        raise ValueError('没有可用清单：给 --share-root/--manifest/--specs-manifest，或 --url')
    token = _token_from(args.machine_token_file, args.token_file)
    base = args.url.rstrip('/')
    data = _read_url(base + '/dl/rules/manifest.json', token)
    with tempfile.NamedTemporaryFile('wb', suffix='.json', delete=False) as f:
        f.write(data)
        rp = f.name
    try:
        e, m = load_rules_manifest(rp)
        entries += e
        meta['rules'] = m
    finally:
        os.remove(rp)
    try:
        sdata = _read_url(base + '/dl/specs/manifest.txt', token)
    except Exception:
        sdata = b''
    if sdata:
        with tempfile.NamedTemporaryFile('wb', suffix='.txt', delete=False) as f:
            f.write(sdata)
            sp = f.name
        try:
            e, sm = load_specs_manifest(sp)
            entries += e
            meta['specs'] = sm
        finally:
            os.remove(sp)
    sources.append(base + '/dl/rules/manifest.json')
    if sdata:
        sources.append(base + '/dl/specs/manifest.txt')
    if not entries:
        raise ValueError('清单为空（rules=%d specs=%d）' % (len(entries), 0))
    return entries, '; '.join(sources), meta


def selftest():
    checks = []
    base = tempfile.mkdtemp(prefix='rule-consistency-selftest-')
    try:
        ws = os.path.join(base, 'ws')
        os.makedirs(os.path.join(ws, '规范'), exist_ok=True)
        os.makedirs(os.path.join(ws, 'publish-pipeline', 'cron'), exist_ok=True)
        a = os.path.join(ws, '规范', 'a.md')
        b = os.path.join(ws, 'publish-pipeline', 'cron', 'task.md')
        with open(a, 'w', encoding='utf-8') as f:
            f.write('# rule A\n')
        with open(b, 'w', encoding='utf-8') as f:
            f.write('# task B\n')
        entries = [
            {'rel': '规范/a.md', 'sha256': sha256_file(a), 'source': 'specs'},
            {'rel': 'publish-pipeline/cron/task.md', 'sha256': sha256_file(b), 'source': 'rules'},
        ]
        r = compare(ws, entries)
        checks.append(('一致 → consistent=True', r['consistent'] and r['ok'] == 2, r))
        with open(a, 'a', encoding='utf-8') as f:
            f.write('dirty\n')
        r = compare(ws, entries)
        checks.append(('改一个文件 → 报出具体 rel', not r['consistent'] and
                       [x['rel'] for x in r['differing']] == ['规范/a.md'], r))
        os.remove(b)
        r = compare(ws, entries)
        checks.append(('缺文件 → missing 报 rel', not r['consistent'] and
                       [x['rel'] for x in r['missing']] == ['publish-pipeline/cron/task.md'], r))
        # specs 清单只用 AGENTS/规范，内容层不混入
        sp = os.path.join(base, 'specs.txt')
        with open(sp, 'w', encoding='utf-8') as f:
            f.write('规范/a.md|%s|5\n' % sha256_file(a))
            f.write('产物库/文档/x.md|deadbeef|5\n')
        e, _ = load_specs_manifest(sp)
        checks.append(('specs 只收 AGENTS/规范，内容层跳过', [x['rel'] for x in e] == ['规范/a.md'], e))
    finally:
        import shutil
        shutil.rmtree(base, ignore_errors=True)
    ok = 0
    for name, passed, detail in checks:
        _log('  %s %s%s' % ('✅' if passed else '❌', name, '' if passed else ('  —— ' + str(detail)[:200])))
        ok += 1 if passed else 0
    _log('\n规则一致性自测 %d/%d' % (ok, len(checks)))
    return 0 if ok == len(checks) else 1


def main(argv=None):
    ap = argparse.ArgumentParser(description='客户机通用规则一致性校验（不追版本号）')
    ap.add_argument('--workspace', default=WS_DEFAULT)
    ap.add_argument('--share-root', default='')
    ap.add_argument('--manifest', default='')
    ap.add_argument('--specs-manifest', default='')
    ap.add_argument('--url', default='')
    ap.add_argument('--token-file', default=r'D:\wbops\channel-token.txt')
    ap.add_argument('--machine-token-file', default=r'D:\wbops\machine-token.txt')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--write-state', default='')
    # 1208：差异包基线（更新包白名单的完整 rel→sha256 清单），由 pull_rules 拉完写、wb_up 回传。
    ap.add_argument('--write-inventory', default='')
    ap.add_argument('--selftest', action='store_true')
    a = ap.parse_args(argv)
    if a.selftest:
        return selftest()
    if a.write_inventory:
        try:
            inv = build_file_inventory(a.workspace)
            write_inventory(a.write_inventory, inv)
            _log('ℹ 文件清单已写：%s（%d 件，版本 %s）'
                 % (a.write_inventory, inv['fileCount'], inv['packageVersion'] or '(读不到)'))
            if inv.get('unreadable'):
                _log('  ⚠ %d 件读不到（清单里没有它们，公司机见缺项会退回全量）：%s'
                     % (len(inv['unreadable']), '、'.join(inv['unreadable'][:5])))
        except Exception as e:
            _log('⚠ 文件清单写不出（差异包基线将退回全量）：%s' % e)
    try:
        entries, source, meta = collect_entries(a)
    except Exception as e:
        _log('❌ 拿不到规则清单（不是通过）：%s' % e)
        return 2
    result = compare(os.path.abspath(a.workspace), entries)
    result['source'] = source
    result['meta'] = meta
    if a.write_state:
        write_state(a.write_state, result, source)
    if a.json:
        _log(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        if result['consistent']:
            _log('✅ 通用规则一致：%d 个文件与公司机相同（来源：%s）' % (result['total'], source))
        else:
            _log('❌ 通用规则不一致：共 %d，差异 %d，缺失 %d，清单冲突 %d'
                 % (result['total'], len(result['differing']), len(result['missing']), len(result['conflicts'])))
            for x in result['differing']:
                _log('   ✗ %s  公司机=%s  本机=%s' % (x['rel'], x['expected'][:12], x['actual'][:12]))
            for x in result['missing']:
                _log('   ? %s  缺失（公司机=%s）' % (x['rel'], x['expected'][:12]))
            for x in result['conflicts']:
                _log('   ! %s  两份清单冲突 rules=%s specs=%s'
                     % (x['rel'], x['rules'][:12], x['specs'][:12]))
            _log('   同步方式：pull_rules.ps1 / sync_deploy_share.ps1；修完重跑本命令')
    return 0 if result['consistent'] else 1


if __name__ == '__main__':
    sys.exit(main())
