# -*- coding: utf-8 -*-
"""gen_release.py —— 版本号与 CHANGELOG 从 git 历史派生（1013 立，取代 bump_version.py 手工升号仪式）

为什么立（取证）：全仓 895 笔提交里 288 笔（32.2%）是纯仪式（`chore(版本号): 升…` + `chore: 重导出
CHANGELOG`），一个逻辑改动平均 3 笔提交、"改了什么"被抄 4 份（提交信息/bump 提交/VERSION.json
changes/CHANGELOG.md）。审计结论＝**派生优于维护**：单一事实源 = git 历史，版本号与 CHANGELOG 都
是它的函数，不再手喂摘要、不再单独提交仪式笔。（背景全文＝《WorkbuddyWorkSpace-规则AI效率审计.md》）

派生规则（**唯一正本就在本文件**；旧 check_version_freshness.js 的 CODE_PATHSPEC 已随 1013 重写迁到这里）：
  · 信号提交 = 提交信息不匹配 RITUAL_PATTERNS（升号/重导出仪式）**且**动了 CODE_PATHSPEC（代码/规则
    路径，数据类排除——progress.json 等被定时任务天天改写，算进来版本号会跟内容生产瞎涨）。
  · **版本号 1208 改版：`<YYYY.MM.DD>.<N>`，N = 全局递增序号（不按天清零）**。
    旧形态 `<YYYY.MM.DD>-r<N>` 保留为「第 0 代」，仅供历史包/旧 tag 参与比较；比较规则见
    `ver_tuple()`：所有新形态恒大于所有旧形态；新形态内部只比序号 N；旧形态内部比 (日期, rN)。
    序号分配＝扫描 **release tag / VERSION.json / 发布更新包/ 包名 / 共享位 LATEST.txt 与包名**
    取已知最大值 +1，**不再按当天信号笔数重算**；日期部分取发版当天（`next_new_version()`）。
    旧号一次性映射表落盘＝`publish-pipeline/references/version-migration.json`，`legacy_ordinal()`
    读取；映射后 `migrationBaseSeq` 之上的第一个新号即「永远大于任何旧号」。
  · 收尾写入（`--write`）不再按提交数升号：已有未消费的预留号就沿用，只有旧形态或上次号已被
    release 消费且又有新信号提交时才分配下一个号。**版本在发布点冻结**（release_pipeline.py）。
  · CHANGELOG.md = 全部信号提交按 conventional 类型分组渲染；头部 `<!-- derive-base: <hash> -->`
    记录生成时的 HEAD。check 用它做**收尾自指容忍**：base..HEAD 的信号提交若只有 1 笔且它动了
    VERSION.json（＝收尾提交本身），CHANGELOG 视为最新（它生成于那笔提交之前，天然记不到自己）。
  · 旧形态 `<YYYY.MM.DD>-r<N>` 的派生逻辑（`derive_head`）保留，只用于第 0 代仓库/CHANGELOG 文案。

用法：
  python scripts/gen_release.py                 # 只读：打印下一个应分配的版本号与在库值对比
  python scripts/gen_release.py --write         # 收尾写入：VERSION.json(version/date) + CHANGELOG.md；绝不提交
  python scripts/gen_release.py --check         # 校验在库版本与 CHANGELOG 是最新派生（供 selfcheck/freshness 调）
  python scripts/gen_release.py --check --json  # 同上，机器可读
  python scripts/gen_release.py --recent 5      # 最近 5 笔信号提交摘要（make_update_package 的「变更」行用）
  python scripts/gen_release.py --selftest      # 正反夹具（临时 git 仓库自证能红）
  python scripts/gen_release.py --repo <dir>    # 指定仓库根（默认从自身位置反推，不写死盘符）
  python scripts/gen_release.py --share-root <dir>   # 让分配号也把共享位 LATEST/包名算进「已知最大值」
退出码：--check 时 0=ok/skip/ahead 1=stale/bad；--selftest 时 0=全过 2=有断言失败；其余 0/非0=成败。
零副作用纪律：默认只读；--write 只写 VERSION.json 与 CHANGELOG.md 两个文件；任何模式都绝不 git commit。
"""
import argparse
import collections
import datetime
import glob
import io
import json
import os
import re
import subprocess
import sys

# 1012 同口径：被管道捕获时控制台是 GBK(936)，打印 ⚠/✅ 会 UnicodeEncodeError 打断整个脚本。
try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))            # publish-pipeline/scripts
PIPE = os.path.dirname(HERE)                                 # publish-pipeline
ROOT_DEFAULT = os.path.dirname(PIPE)                         # 工作空间根（从自身位置反推，禁写死）

VERSION_REL = os.path.join('publish-pipeline', 'VERSION.json')
CHANGELOG_REL = 'CHANGELOG.md'

# 仪式提交（派生时排除；这两类提交在派生模式下不再需要存在）
RITUAL_PATTERNS = [
    re.compile(r'^chore\(版本号\)'),
    re.compile(r'^chore[:：]\s*重导出\s*CHANGELOG'),
]

# 「代码/规则」路径 = 升号对它有意义的提交范围（数据类排除，正本自 check_version_freshness.js 迁入）
CODE_PATHSPEC = [
    'publish-pipeline', 'runtime', '工具脚本', '规范', 'AGENTS.md', '.workbuddy/skills',
    ':(exclude)publish-pipeline/out', ':(exclude)publish-pipeline/profiles', ':(exclude)publish-pipeline/input',
    ':(exclude)publish-pipeline/auth-state', ':(exclude)publish-pipeline/auth-state/*',
    ':(exclude)publish-pipeline/progress.json', ':(exclude)publish-pipeline/daily-run-log.json',
    ':(exclude)publish-pipeline/example_b-batch-ledger.json',
]

# 1207：信号提交收紧。旧判据「动 CODE_PATHSPEC 且非仪式」把 docs(release)/chore(ledger)/记忆日志
# 也算成换号，白天并行会话越多号漂得越快（1106 一天 8 次）。现在按**改动内容**判：
#   · 代码/规则/门禁路径（下三段）＝实质；
#   · 文档记录/记忆日志/产物台账/收尾台账（SIGNAL_EXCLUDE_*）＝只记账；
#   · 类型不参与判定——`chore(pipeline): 收口 5 个文件` 若真动代码仍要换号，否则改了代码却发不出新号；
#     而 `docs(release): 派生 CHANGELOG` 只动 VERSION/CHANGELOG，不换号。
# 兼容：CODE_PATHSPEC 保留给 dirty 检查与外部脚本（别删，历史引用按名）。
CODE_INCLUDE_DIRS = ['publish-pipeline', 'runtime', '工具脚本', '规范', '.workbuddy/skills']
CODE_INCLUDE_FILES = {'AGENTS.md'}
CODE_EXCLUDE_DIRS = [
    'publish-pipeline/out/', 'publish-pipeline/profiles/', 'publish-pipeline/input/',
    'publish-pipeline/auth-state/', 'publish-pipeline/update-packages/',
]
CODE_EXCLUDE_FILES = {
    'publish-pipeline/progress.json', 'publish-pipeline/daily-run-log.json',
    'publish-pipeline/example_b-batch-ledger.json',
    # 1208：发版单一清单是「产物记录」不是代码——它由 release_pipeline 在发版后追加，
    # 若计入信号路径，每次发版都会把工作区弄脏，下一次发版被自己的记录拦住。
    'publish-pipeline/references/release-ledger.json',
}
# 只记账、不换号（规范册/AGENTS/门禁脚本不在此列：规则改动属于实质）
SIGNAL_EXCLUDE_DIRS = ['.workbuddy/memory/', '产物库/', '临时文件/', '_archive/']
SIGNAL_EXCLUDE_FILES = {'publish-pipeline/VERSION.json', 'CHANGELOG.md'}

TYPE_ORDER = ['feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'build', 'ci', 'chore', 'style', 'data', 'tools']
TYPE_LABEL = {
    'feat': '新功能', 'fix': '修复', 'perf': '性能', 'refactor': '重构',
    'docs': '文档/规则', 'test': '测试/门禁', 'build': '构建', 'ci': 'CI',
    'chore': '杂项', 'style': '格式', 'data': '数据', 'tools': '工具', 'other': '其它',
}
CONV = re.compile(r'^([a-z]+)(\([^)]*\))?(!?)[:：]\s*(.*)$')
# 1208：两代版本号。CURRENT＝现行 `<YYYY.MM.DD>.<全局序号>`；LEGACY＝旧 `<YYYY.MM.DD>-r<N>`。
CURRENT_VER_RE = re.compile(r'^(\d{4})\.(\d{2})\.(\d{2})\.(\d{4,})$')
LEGACY_VER_RE = re.compile(r'^(\d{4})\.(\d{2})\.(\d{2})-r(\d+)$')
VER_RE = LEGACY_VER_RE   # 兼容旧引用：派生号（derive_head）仍是旧形态
BASE_MARK_RE = re.compile(r'<!--\s*derive-base:\s*([0-9a-f]{7,40})\s*-->')
SEP_REC = '\x1e'
SEP_FIELD = '\x1f'
PKG_DIR = '发布更新包'
MIGRATION_REL = os.path.join('publish-pipeline', 'references', 'version-migration.json')


def git_exe(repo):
    p = os.path.join(repo, 'runtime', 'git', 'cmd', 'git.exe')
    return p if os.path.isfile(p) else 'git'


def git(repo, args, env_extra=None, timeout=60):
    """一律 cwd=repo 不用 -C（0921 实测：git.exe 与仓库跨盘时 -C 直接失败）。失败返回 None。"""
    env = dict(os.environ, GIT_TERMINAL_PROMPT='0')
    if env_extra:
        env.update(env_extra)
    try:
        r = subprocess.run([git_exe(repo)] + args, cwd=repo, capture_output=True,
                           encoding='utf-8', errors='replace', timeout=timeout, env=env)
    except Exception:
        return None
    if r.returncode != 0:
        return None
    return r.stdout or ''


def is_repo(repo):
    out = git(repo, ['rev-parse', '--is-inside-work-tree'])
    return bool(out and out.strip() == 'true')


def is_ritual(subject):
    return any(p.search(subject) for p in RITUAL_PATTERNS)


def parse_conventional(subject):
    m = CONV.match(subject)
    if m:
        return m.group(1).lower(), (m.group(2) or '').strip('()'), bool(m.group(3)), m.group(4).strip()
    return 'other', '', False, subject.strip()


def _rel_norm(p):
    return str(p or '').replace('\\', '/').lstrip('./').strip()


def is_code_path(rel):
    """是否落在「代码/规则/门禁」范围（数据类与本机运行态已排除）。"""
    r = _rel_norm(rel)
    if not r:
        return False
    if r in CODE_EXCLUDE_FILES:
        return False
    for d in CODE_EXCLUDE_DIRS:
        if r == d.rstrip('/') or r.startswith(d):
            return False
    if r in CODE_INCLUDE_FILES:
        return True
    for d in CODE_INCLUDE_DIRS:
        if r == d or r.startswith(d + '/'):
            return True
    return False


def is_signal_path(rel):
    """实质改动路径：代码/规则/门禁，再排除纯记账（记忆日志、产物台账、VERSION/CHANGELOG）。"""
    r = _rel_norm(rel)
    if not r or not is_code_path(r):
        return False
    if r in SIGNAL_EXCLUDE_FILES:
        return False
    for d in SIGNAL_EXCLUDE_DIRS:
        if r == d.rstrip('/') or r.startswith(d):
            return False
    return True


def log_commits_with_files(repo, rev='HEAD'):
    """git log → [{h,date,subject,files}]（时间倒序）。一次调用取回文件清单，避免逐笔子进程。"""
    args = ['-c', 'core.quotePath=false', 'log', rev, '--date=short', '--name-only',
            '--pretty=format:' + SEP_REC + '%h' + SEP_FIELD + '%ad' + SEP_FIELD + '%s']
    raw = git(repo, args, timeout=180)
    if raw is None:
        return None
    out = []
    for rec in raw.split(SEP_REC):
        rec = rec.strip('\n')
        if not rec.strip():
            continue
        lines = rec.splitlines()
        parts = lines[0].split(SEP_FIELD)
        if len(parts) < 3:
            continue
        files = []
        for ln in lines[1:]:
            f = ln.strip().strip('"')
            if f:
                files.append(_rel_norm(f))
        out.append({'h': parts[0], 'date': parts[1], 'subject': parts[2], 'files': files})
    return out


def collect_between(repo, base):
    """base..HEAD 区间的 (all, signal)，口径与 collect 相同。"""
    allc = log_commits_with_files(repo, rev='%s..HEAD' % base)
    if allc is None:
        return None, None
    signal = []
    for c in allc:
        if is_ritual(c['subject']):
            continue
        if any(is_signal_path(f) for f in c.get('files') or []):
            signal.append(c)
    return allc, signal


def collect(repo, rev='HEAD'):
    """返回 (all_commits, signal_commits)；git 不可用时 (None, None)。

    1207 起 signal 判据＝**动实质路径**（代码/规则/门禁；docs/chore/记忆/产物/收尾台账不算），
    类型只用于排除仪式提交。判据唯一实现在 is_signal_path()，别在别处再抄一份。
    """
    allc = log_commits_with_files(repo, rev=rev)
    if allc is None:
        return None, None
    signal = []
    for c in allc:
        if is_ritual(c['subject']):
            continue
        if any(is_signal_path(f) for f in c.get('files') or []):
            signal.append(c)
    return allc, signal


def derive_head(signal):
    """HEAD 态派生：D=最新信号提交日期，N=D 当天信号笔数。无信号提交返回 None。"""
    if not signal:
        return None
    d = signal[0]['date']
    n = sum(1 for c in signal if c['date'] == d)
    return '%s-r%d' % (d.replace('-', '.'), n)


def derive_write(signal, pending_signal=False):
    """旧形态派生（仅供第 0 代仓库与 CHANGELOG 文案；新仓库请用 next_new_version）。"""
    derived = derive_head(signal)
    if pending_signal:
        today = datetime.date.today().strftime('%Y-%m-%d')
        n = sum(1 for c in (signal or []) if c['date'] == today)
        return '%s-r%d' % (today.replace('-', '.'), n + 1)
    return derived


# ───────────────────────── 版本号两代：解析 / 比较 / 分配（1208） ─────────────────────────
def is_current_version(v):
    return bool(CURRENT_VER_RE.match((v or '').strip()))


def is_legacy_version(v):
    return bool(LEGACY_VER_RE.match((v or '').strip()))


def current_seq(v):
    """现行形态的全局序号；不是现行形态返回 None。"""
    m = CURRENT_VER_RE.match((v or '').strip())
    return int(m.group(4)) if m else None


def format_current_version(day=None, seq=1):
    """`<YYYY.MM.DD>.<序号>`；序号至少 4 位零填充，超过 4 位按实际位数。"""
    day = day or datetime.date.today()
    if isinstance(day, str):
        day = datetime.date(*[int(x) for x in day.replace('.', '-').split('-')])
    return '%s.%04d' % (day.strftime('%Y.%m.%d'), int(seq))


def ver_tuple(v):
    """可比较的版本 key（5 元组），两代混排也用同一个 key：

      · 现行 `<YYYY.MM.DD>.<N>` → `(1, 0, 0, 0, N)`（第 1 代，只看全局序号）
      · 旧   `<YYYY.MM.DD>-r<N>` → `(0, Y, M, D, N)`（第 0 代，按日期再按 r 号）

    第 0 位是「代」：所有现行号恒大于所有旧号，因此新旧混排永远得出「新号更新」。
    """
    if not isinstance(v, str):
        return None
    s = v.strip()
    m = CURRENT_VER_RE.match(s)
    if m:
        return (1, 0, 0, 0, int(m.group(4)))
    m = LEGACY_VER_RE.match(s)
    if m:
        return (0, int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4)))
    return None


version_key = ver_tuple


def read_migration(repo):
    """读旧号→序号映射表；缺失/坏 JSON 返回 {}（不阻断，比较仍靠「代」排序）。"""
    try:
        with io.open(os.path.join(repo, MIGRATION_REL), 'r', encoding='utf-8') as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def legacy_ordinal(v, repo=None):
    """旧号在该迁移表里的序号；表里没有的旧号归到 migrationBaseSeq（仍低于任何新号）。"""
    data = read_migration(repo or ROOT_DEFAULT)
    mp = data.get('map') or {}
    try:
        if isinstance(v, str) and v.strip() in mp:
            return int(mp[v.strip()])
    except (TypeError, ValueError):
        pass
    try:
        return int(data.get('migrationBaseSeq') or 1)
    except (TypeError, ValueError):
        return 1


def _package_versions(dirpath):
    out = []
    for p in glob.glob(os.path.join(dirpath, 'PublishCenter-update-*.zip')):
        m = re.search(r'PublishCenter-update-(.+)\.zip$', os.path.basename(p))
        if m and ver_tuple(m.group(1)):
            out.append(m.group(1))
    return out


def collect_known_versions(repo, share_root=None):
    """扫描所有「已知版本号」来源，供取号与防降级比较（唯一实现）。

    来源：release tag / VERSION.json / 本地 `发布更新包/` 包名 / 共享位 `LATEST.txt` 与包名。
    `released` 不含 VERSION.json（它可能是尚未发版的预留号）。
    """
    info = {'tags': [], 'version_json': None, 'local_packages': [],
            'share_latest': None, 'share_packages': [], 'released': [], 'all': []}
    info['tags'] = [v for v in (parse_release_tag(t) for t in list_release_tags(repo)) if v]
    vf = read_version_file(repo)
    info['version_json'] = (vf or {}).get('version') or None
    info['local_packages'] = _package_versions(os.path.join(repo, PKG_DIR))
    if share_root:
        try:
            with io.open(os.path.join(share_root, 'updates', 'LATEST.txt'), 'r', encoding='utf-8') as f:
                info['share_latest'] = (f.read().strip() or None)
        except OSError:
            pass
        info['share_packages'] = _package_versions(os.path.join(share_root, 'updates'))
    released = list(info['tags']) + list(info['local_packages']) + list(info['share_packages'])
    if info['share_latest']:
        released.append(info['share_latest'])
    info['released'] = sorted({v for v in released if ver_tuple(v)}, key=ver_tuple)
    allv = list(info['released'])
    if info['version_json'] and ver_tuple(info['version_json']):
        allv.append(info['version_json'])
    info['all'] = sorted(set(allv), key=ver_tuple)
    return info


def max_known_version(repo, share_root=None):
    """全部来源（含 VERSION.json 预留号）里的最大版本。"""
    allv = collect_known_versions(repo, share_root)['all']
    return allv[-1] if allv else None


def max_released_version(repo, share_root=None):
    """已发布产物（tag / 包 / 共享位）里的最大版本；不含 VERSION.json 预留号。"""
    rel = collect_known_versions(repo, share_root)['released']
    return rel[-1] if rel else None


def next_new_version(repo, share_root=None, today=None, honor_reservation=True):
    """分配下一个现行版本号：日期＝发版当天，序号＝已知最大值 +1（全局，不按天清零）。

    · 若 VERSION.json 已有一个**尚未被 release 消费**的预留号（其序号 > 已发布最大序号），
      默认沿用该预留号（只把日期改成今天），避免每次收尾都空涨号。
    · 否则序号 = 已发布最大序号 +1；一个现行号都没发过时，用迁移表 `migrationBaseSeq`
      （＝旧号映射序号的最大值 +1），保证新号永远大于任何旧号。
    """
    info = collect_known_versions(repo, share_root)
    released_seqs = [current_seq(v) for v in info['released'] if current_seq(v) is not None]
    if released_seqs:
        base = max(released_seqs)
    else:
        legacy = [v for v in info['all'] if is_legacy_version(v)]
        base = max([legacy_ordinal(v, repo) for v in legacy] or [0])
    reserved = current_seq(info['version_json'])
    if honor_reservation and reserved is not None and reserved > base:
        seq = reserved
    else:
        seq = base + 1
    return format_current_version(today, seq)


def render_changelog(allc, signal, version_str, base_hash):
    """纯函数渲染（字节可复现；不含墙钟——同一 base 重渲两次必须一致，否则 --check 会假红）。"""
    ritual_n = sum(1 for c in (allc or []) if is_ritual(c['subject']))
    total = len(allc or [])
    grouped = collections.OrderedDict()
    for c in (signal or []):
        typ, scope, bang, desc = parse_conventional(c['subject'])
        grouped.setdefault(typ, []).append((c, scope, bang, desc))
    cm = CURRENT_VER_RE.match(version_str or '')
    lm = LEGACY_VER_RE.match(version_str or '')
    if cm:
        ver_note = '全局序号 #%d（发版日期 %s-%s-%s；序号不按天清零）' % (
            int(cm.group(4)), cm.group(1), cm.group(2), cm.group(3))
    elif lm:
        d_iso = '%s-%s-%s' % (lm.group(1), lm.group(2), lm.group(3))
        n_day = sum(1 for c in (signal or []) if c['date'] == d_iso)
        ver_note = '旧形态派生＝%s 当天 %d 笔信号提交' % (d_iso, n_day)
    else:
        ver_note = '（版本串既不是 <YYYY.MM.DD>.<N>，也不是旧 <YYYY.MM.DD>-r<N>）'
    L = []
    L.append('# CHANGELOG（从 git 提交历史自动派生）')
    L.append('')
    L.append('> 事实源＝git 提交历史。信号提交＝动过代码/规则路径（publish-pipeline/runtime/工具脚本/规范/AGENTS.md/.workbuddy\\skills，')
    L.append('> 数据类排除）且非升号仪式的提交。本文件由 `publish-pipeline/scripts/gen_release.py --write` 派生写入（收尾器 `wrapup.py` 会自动调），')
    L.append('> **勿手改**——手改会被 `--check` 判红。派生规则正本＝gen_release.py 头注。')
    L.append('> 旧手工摘要（VERSION.json 的 changes 数组，2026-08~2026-10-13 共 534 条）已于 1013 移出运行时配置；')
    L.append('> 全文在 git 历史：`git log -p --follow -- publish-pipeline/VERSION.json`。')
    L.append('<!-- derive-base: %s -->' % (base_hash or ''))
    L.append('')
    L.append('当前版本：**%s**（%s；格式契约＝apply_update_package.py 防回滚闸/更新包命名/9876 徽标，字面不变）' % (version_str or '?', ver_note))
    L.append('')
    L.append('统计：全部提交 %d 笔 → 信号 %d 笔；已过滤仪式提交 %d 笔（占全部 %.1f%%，派生模式下不再产生）'
             % (total, len(signal or []), ritual_n, 100.0 * ritual_n / total if total else 0))
    L.append('')
    L.append('---')
    for typ in TYPE_ORDER + [t for t in grouped if t not in TYPE_ORDER]:
        if typ not in grouped:
            continue
        rows = grouped[typ]
        L.append('')
        L.append('## %s（%s） · %d 条' % (TYPE_LABEL.get(typ, typ), typ, len(rows)))
        L.append('')
        for c, scope, bang, desc in rows:
            flag = ' **[破坏性]**' if bang else ''
            sc = ('**%s** ' % scope) if scope else ''
            L.append('- %s`%s` %s（%s）%s' % (sc, c['h'], desc, c['date'], flag))
    return '\n'.join(L) + '\n'


def read_version_file(repo):
    p = os.path.join(repo, VERSION_REL)
    try:
        with io.open(p, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return None


def read_changelog(repo):
    p = os.path.join(repo, CHANGELOG_REL)
    if not os.path.isfile(p):
        return None
    with io.open(p, 'r', encoding='utf-8', newline='') as f:
        return f.read()


def norm_eol(s):
    return (s or '').replace('\r\n', '\n')


def head_hash(repo):
    out = git(repo, ['rev-parse', 'HEAD'])
    return (out or '').strip() or None


def commit_touches(repo, h, rel_git):
    out = git(repo, ['show', '--name-only', '--pretty=format:', h])
    if out is None:
        return False
    return any(ln.strip() == rel_git for ln in out.splitlines())


def check(repo):
    """返回 dict：status/version_status/changelog_status/derived/in_repo/reason/fix。
    status 取两侧最差：ok < skip < ahead < stale < bad。"""
    ORDER = {'ok': 0, 'skip': 1, 'ahead': 2, 'stale': 3, 'bad': 4}
    res = {'status': 'skip', 'version_status': 'skip', 'changelog_status': 'skip',
           'derived': '', 'in_repo': '', 'reason': '', 'fix': ''}
    if not os.path.isdir(os.path.join(repo, '.git')) or not is_repo(repo):
        res['reason'] = '不是 git 仓库（整体包分发不带 .git，新机降级属正常，不误报）'
        return res
    allc, signal = collect(repo)
    if signal is None:
        res['reason'] = 'git 不可用（runtime\\git 与 PATH 都取不到）'
        return res
    vf = read_version_file(repo)
    if vf is None:
        res['version_status'] = 'bad'
        res['reason'] = '读不到/解析不了 publish-pipeline/VERSION.json'
        res['fix'] = '恢复＝runtime\\git\\cmd\\git.exe checkout -- publish-pipeline/VERSION.json；再跑 runtime\\python\\python.exe publish-pipeline\\scripts\\gen_release.py --write'
    else:
        res['in_repo'] = vf.get('version', '')
        tv = ver_tuple(vf.get('version'))
        if not tv:
            res['derived'] = '(不是有效版本号)'
            res['version_status'] = 'bad'
            res['reason'] = 'VERSION.json 的 version 既不是新形态 <YYYY.MM.DD>.<N>，也不是旧形态 <YYYY.MM.DD>-r<N>：%r' % vf.get('version')
            res['fix'] = '跑 runtime\\python\\python.exe publish-pipeline\\scripts\\gen_release.py --write 重写'
        elif tv[0] == 1:
            # 现行形态：序号是全局单调的权威值，不再按提交数派生；只防「在库号低于已发布最大号」的倒挂。
            res['derived'] = res['in_repo']
            rel_max = max_released_version(repo)
            if rel_max and tv < ver_tuple(rel_max):
                res['version_status'] = 'stale'
                res['reason'] = '在库版本 %s 低于已发布最大版本 %s（回退/改小？）' % (vf.get('version'), rel_max)
                res['fix'] = '发版＝runtime\\python\\python.exe publish-pipeline\\scripts\\release_pipeline.py（按已知最大值 +1 重新取号）'
            else:
                res['version_status'] = 'ok'
        else:
            # 旧形态（迁移前）：沿用 HEAD 派生比较，保住历史仓库的滞后检测。
            derived = derive_head(signal)
            res['derived'] = derived or '(无信号提交)'
            td = ver_tuple(derived) if derived else None
            if not td:
                res['version_status'] = 'skip'
                res['reason'] = '仓库还没有信号提交（无派生基准）'
            elif tv == td:
                res['version_status'] = 'ok'
            elif tv < td:
                res['version_status'] = 'stale'
                res['reason'] = '旧形态版本滞后：HEAD 派生 %s > 在库 %s' % (derived, vf.get('version'))
                res['fix'] = '收尾＝runtime\\python\\python.exe publish-pipeline\\scripts\\wrapup.py（会把旧号一次性迁移为全局序号形态）'
            else:
                res['version_status'] = 'ahead'
                res['reason'] = '旧形态版本超前：在库 %s > HEAD 派生 %s（发版冻结/未提交）' % (vf.get('version'), derived)
    # CHANGELOG 侧
    cl = read_changelog(repo)
    if cl is None:
        res['changelog_status'] = 'stale'
        res['reason'] = (res['reason'] + '；' if res['reason'] else '') + 'CHANGELOG.md 不存在'
        res['fix'] = res['fix'] or '跑 runtime\\python\\python.exe publish-pipeline\\scripts\\gen_release.py --write'
    else:
        bm = BASE_MARK_RE.search(cl)
        if not bm:
            res['changelog_status'] = 'bad'
            res['reason'] = (res['reason'] + '；' if res['reason'] else '') + 'CHANGELOG.md 没有 derive-base 标记（旧手工形态或被手改）'
            res['fix'] = '跑 runtime\\python\\python.exe publish-pipeline\\scripts\\gen_release.py --write 切换为派生形态（旧内容在 git 历史）'
        else:
            base = bm.group(1)
            if git(repo, ['cat-file', '-e', base + '^{commit}']) is None:
                res['changelog_status'] = 'bad'
                res['reason'] = (res['reason'] + '；' if res['reason'] else '') + 'derive-base %s 在仓库里找不到（历史被重写/amend？）' % base[:12]
                res['fix'] = '重跑 gen_release.py --write 以当前 HEAD 重新派生'
            else:
                allb, sigb = collect(repo, rev=base)
                expect = render_changelog(allb, sigb, res['in_repo'] or (read_version_file(repo) or {}).get('version', ''), base)
                if norm_eol(cl) != norm_eol(expect):
                    res['changelog_status'] = 'bad'
                    res['reason'] = (res['reason'] + '；' if res['reason'] else '') + 'CHANGELOG.md 与按 derive-base 重渲的派生结果不一致（派生物被手改）'
                    res['fix'] = '重跑 gen_release.py --write（派生物手改无效，改动请落在提交信息里）'
                else:
                    _after_all, after_sig = collect_between(repo, base)
                    after_sig = after_sig or []
                    if not after_sig:
                        res['changelog_status'] = 'ok'
                    elif len(after_sig) == 1 and (commit_touches(repo, after_sig[0]['h'], VERSION_REL.replace('\\', '/'))
                                                  or commit_touches(repo, after_sig[0]['h'], CHANGELOG_REL)):
                        res['changelog_status'] = 'ok'   # 收尾自指容忍：那 1 笔就是收尾提交本身
                                                          # （1207：发版冻结后版本可能不变，收尾只改 CHANGELOG 也要认）
                    else:
                        res['changelog_status'] = 'stale'
                        res['reason'] = (res['reason'] + '；' if res['reason'] else '') + ('CHANGELOG 落后：derive-base 之后有 %d 笔信号提交没进派生' % len(after_sig))
                        res['fix'] = '收尾＝runtime\\python\\python.exe publish-pipeline\\scripts\\wrapup.py（或 gen_release.py --write + 一笔提交）'
    worst = 'ok'
    for k in ('version_status', 'changelog_status'):
        if ORDER[res[k]] > ORDER[worst]:
            worst = res[k]
    res['status'] = worst
    # 附带情报（不算负项）：代码/规则路径已改未提交的文件——收尾常漏在这一步（1c 的黄项提示消费它）
    st = git(repo, ['status', '--porcelain', '--'] + CODE_PATHSPEC) or ''
    res['dirty'] = [ln[3:].strip().strip('"') for ln in st.splitlines()
                    if ln.strip() and not ln.strip().endswith('VERSION.json')]
    if not res['reason']:
        res['reason'] = {'ok': '版本与 CHANGELOG 均为最新派生', 'skip': '环境降级（见 reason）',
                         'ahead': '发版冻结/收尾在途', 'stale': '待收尾派生', 'bad': '派生形态被破坏'}[worst]
    return res


def _version_date_iso(version):
    """版本串 → ISO 日期（两代都支持；解析不了退回今天）。"""
    m = CURRENT_VER_RE.match(version or '') or LEGACY_VER_RE.match(version or '')
    if m:
        return '%s-%s-%s' % (m.group(1), m.group(2), m.group(3))
    return datetime.date.today().strftime('%Y-%m-%d')


def _write_version_files(repo, version, base, allc, signal, say, note=''):
    """写 VERSION.json + CHANGELOG.md（不提交）。write / release_write 共用。"""
    today = _version_date_iso(version)
    vpath = os.path.join(repo, VERSION_REL)
    old = read_version_file(repo) or {}
    dropped = len(old.get('changes') or [])
    data = collections.OrderedDict()
    data['version'] = version
    data['date'] = today
    data['releaseTool'] = ('版本号与 CHANGELOG 由 publish-pipeline/scripts/gen_release.py 从 git 历史派生（1013 起）；'
                           '收尾＝runtime\\python\\python.exe publish-pipeline\\scripts\\wrapup.py；'
                           '发版冻结＝release_pipeline.py（tag 为准，包内 VERSION.json 取自 tag）。'
                           '别手改本文件的 version/date：机器算比人记可靠（0911-0912 两次手改都漂过）。'
                           '校验＝gen_release.py --check（selfcheck 1c 接线）。' + note)
    if old.get('requires'):
        data['requires'] = old['requires']
    with io.open(vpath, 'w', encoding='utf-8', newline='') as f:
        f.write(json.dumps(data, ensure_ascii=False, indent=2))
    text = render_changelog(allc, signal, version, base)
    cpath = os.path.join(repo, CHANGELOG_REL)
    with io.open(cpath, 'w', encoding='utf-8', newline='') as f:
        f.write(text)
    say('已写入      :', VERSION_REL, ('（changes 数组 %d 条已移出——历史见 git log -p -- publish-pipeline/VERSION.json）' % dropped) if dropped else '')
    say('已写入      :', CHANGELOG_REL, '（%d 字节，%d 笔信号提交）' % (len(text.encode('utf-8')), len(signal or [])))
    return data


def write(repo, quiet=False, pending_signal=False):
    say = (lambda *a: None) if quiet else print
    if not is_repo(repo):
        say('❌ --write 需要 git 仓库（派生的事实源就是 git 历史）：', repo)
        return 1
    allc, signal = collect(repo)
    if signal is None:
        say('❌ git 不可用，无法派生')
        return 1
    base = head_hash(repo)
    old_v = (read_version_file(repo) or {}).get('version')
    tags = list_release_tags(repo)
    if tags:
        _, sig_since = collect_between(repo, tags[-1])
        has_new_work = bool(sig_since)
    else:
        has_new_work = bool(signal)
    old_is_legacy = bool(old_v) and ver_tuple(old_v) is not None and ver_tuple(old_v)[0] == 0
    # 无需换号：已有现行预留号、且上次 release 之后没有新的信号提交（纯 docs/chore 收尾不空涨号）。
    if old_v and not old_is_legacy and not has_new_work and not pending_signal:
        say('ℹ 本轮没有新的实质改动（或预留号尚未被 release 消费），保留在库版本 %s，不换号' % old_v)
        return 0
    version = next_new_version(repo)
    # 发版冻结下限：绝不把在库号改小。
    if old_v and ver_tuple(old_v) and ver_tuple(version) and ver_tuple(old_v) > ver_tuple(version):
        say('ℹ 在库版本 %s 高于本次分配 %s（发版冻结下限），保留在库号不降级' % (old_v, version))
        version = old_v
    _write_version_files(repo, version, base, allc, signal, say)
    seq = current_seq(version)
    say('分配版本    :', version, '（%s；全局序号 #%s；base=%s）'
        % ('旧号已迁移为新形态' if old_is_legacy else
           ('待提交信号改动 +1' if pending_signal else '沿用未消费预留号'),
           seq, (base or '')[:12]))
    say('')
    say('下一步＝把这两个文件随本轮改动**一笔提交**：')
    say('  有代码/规则/门禁改动 → 用 feat/fix/refactor/... 信号格式；纯收尾 → chore(收尾): 派生版本')
    say('  runtime\\git\\cmd\\git.exe add -- <本轮改动路径> publish-pipeline/VERSION.json CHANGELOG.md')
    say('  runtime\\git\\cmd\\git.exe commit -m "feat/fix/chore(范围): 摘要"')
    say('提交后校验：runtime\\python\\python.exe publish-pipeline\\scripts\\gen_release.py --check')
    return 0


# ────────────────────────── 发版冻结（1207）与 tag ──────────────────────────

RELEASE_TAG_RE = re.compile(
    r'^release-((?:\d{4}\.\d{2}\.\d{2}-r\d+)|(?:\d{4}\.\d{2}\.\d{2}\.\d{4,}))$')


def release_tag_name(version):
    return 'release-' + str(version).strip()


def parse_release_tag(tag):
    m = RELEASE_TAG_RE.match((tag or '').strip())
    return m.group(1) if m else None


def list_release_tags(repo):
    """仓内所有 release-<版本> tag，按版本升序。取不到返回 []。"""
    raw = git(repo, ['tag', '--list', 'release-*'])
    if not raw:
        return []
    tags = [t.strip() for t in raw.splitlines() if parse_release_tag(t.strip())]
    tags.sort(key=lambda t: ver_tuple(parse_release_tag(t)) or (0, 0, 0, 0, 0))
    return tags


def max_release_version(repo):
    tags = list_release_tags(repo)
    return parse_release_tag(tags[-1]) if tags else None


def release_write(repo, version=None, quiet=False, share_root=None):
    """发版冻结写入：VERSION.json = version（默认按全局序号分配），CHANGELOG base=HEAD。

    版本在**发布点**冻结：显式版本优先（release_pipeline.pick_version 已在共享位口径下选好）；
    未给时用 next_new_version()（发版当天日期 + 全局序号）。发版提交用 chore(release): 非信号提交。
    """
    say = (lambda *a: None) if quiet else print
    if not is_repo(repo):
        say('❌ --release-write 需要 git 仓库：', repo)
        return None
    allc, signal = collect(repo)
    if signal is None:
        say('❌ git 不可用，无法派生')
        return None
    derived = derive_head(signal)
    version = (version or '').strip() or next_new_version(repo, share_root=share_root)
    if not version or not ver_tuple(version):
        say('❌ 没有可冻结的版本号（分配=%r，显式=%r）' % (next_new_version(repo, share_root=share_root), version))
        return None
    base = head_hash(repo)
    _write_version_files(repo, version, base, allc, signal, say,
                         note=' 发版冻结版本；tag=%s。' % release_tag_name(version))
    say('发版冻结版本:', version, '（全局序号 #%s；base=%s）'
        % (current_seq(version) if current_seq(version) is not None else derived, (base or '')[:12]))
    return version


def recent(repo, n):
    allc, signal = collect(repo)
    if signal is None:
        print('(git 不可用)')
        return 1
    for c in signal[:n]:
        print('- %s %s %s' % (c['date'], c['h'], c['subject']))
    return 0


# ────────────────────────── 正反自测（临时 git 仓库，逐例证明能红） ──────────────────────────

def selftest():
    import tempfile
    import shutil
    tmp = tempfile.mkdtemp(prefix='genrelease-selftest-')
    passed, failed = 0, 0

    def assert_(name, cond, got=''):
        nonlocal passed, failed
        if cond:
            passed += 1
            print('  [OK]   ' + name)
        else:
            failed += 1
            print('  [NG]   ' + name + ' —— 实测 ' + repr(got)[:300])

    def sh(repo, args, env_extra=None):
        env = dict(os.environ, GIT_TERMINAL_PROMPT='0')
        if env_extra:
            env.update(env_extra)
        r = subprocess.run([git_exe(repo)] + args, cwd=repo, capture_output=True,
                           encoding='utf-8', errors='replace', env=env)
        return r

    IDENT = ['-c', 'user.email=t@t', '-c', 'user.name=T', 'commit.gpgsign=false']

    def mkrepo(name):
        d = os.path.join(tmp, name)
        os.makedirs(d, exist_ok=True)
        sh(d, ['init', '-q', '-b', 'main'])
        return d

    def wfile(d, rel, text):
        p = os.path.join(d, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with io.open(p, 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)

    def commit(d, msg, date_iso=None):
        sh(d, ['add', '-A'])
        env = None
        if date_iso:
            env = {'GIT_AUTHOR_DATE': date_iso + 'T12:00:00', 'GIT_COMMITTER_DATE': date_iso + 'T12:00:00'}
        return sh(d, ['-c', 'user.email=t@t', '-c', 'user.name=T', '-c', 'commit.gpgsign=false',
                      'commit', '-q', '--allow-empty', '-m', msg], env_extra=env)

    def do_write(d):
        """调用 write()（导入本模块自身逻辑，避免子进程编码干扰；quiet 免打印噪音混进自测输出）。"""
        return write(d, quiet=True)

    try:
        g = sh(tmp, ['--version'])
        if g.returncode != 0:
            print('  [SKIP] git 不可用，跳过自测')
            print('\n--selftest 0/0（git 缺失）')
            return 0
        today = datetime.date.today().strftime('%Y-%m-%d')
        yesterday = (datetime.date.today() - datetime.timedelta(days=1)).strftime('%Y-%m-%d')

        # ① 收尾闭环（1208）：昨天代码 → 今天待提交代码 → write → 一笔信号提交 → check 必须 ok；
        #    新形态 = 日期 + 全局序号，第一个号从 0001 起。
        A = mkrepo('a')
        wfile(A, 'publish-pipeline/code.js', '// v1\n')
        commit(A, 'feat(管线): 第一笔代码', date_iso=yesterday)
        wfile(A, 'publish-pipeline/code.js', '// v2\n')  # 今天待提交的实质改动
        assert_('write 模式退出 0（含待提交信号）', write(A, quiet=True, pending_signal=True) == 0)
        vf = read_version_file(A)
        v_a = today.replace('-', '.') + '.0001'
        assert_('写入版本 = 今天.0001（全局序号从 1 起，不按当天笔数）',
                vf and vf.get('version') == v_a, vf)
        assert_('VERSION.date = 今天', vf and vf.get('date') == today, vf)
        r = check(A)
        assert_('现行形态版本 + CHANGELOG 刚写 → ok', r['status'] == 'ok' and r['version_status'] == 'ok', r)
        commit(A, 'fix(管线): 第二笔代码 + 派生版本')
        r = check(A)
        assert_('收尾提交后 → 全绿 ok（自指容忍生效）', r['status'] == 'ok', r)
        assert_('derived == 在库版本（现行形态）', r['derived'] == r['in_repo'] == v_a, r)

        # ①b docs/chore/记忆 提交不空涨号；代码提交也不在提交时改号（号只在收尾/发版分配）
        H = mkrepo('h')
        wfile(H, 'publish-pipeline/code.js', '// v1\n')
        commit(H, 'feat: 代码', date_iso=yesterday)
        write(H, quiet=True)
        commit(H, 'chore(收尾): 派生')
        base_v = read_version_file(H).get('version')
        wfile(H, '.workbuddy/memory/MEMORY.md', '- 记忆日志\n')
        commit(H, 'docs(memory): 记忆日志')
        r = check(H)
        assert_('docs(记忆)/chore(收尾台账) 不计信号 → 不换号', r['derived'] == base_v, r)
        wfile(H, 'publish-pipeline/scripts/check_x.js', '// gate\n')
        commit(H, 'chore(gate): 新增门禁')
        r = check(H)
        assert_('代码提交本身不改号（号只在收尾/发版分配）', r['in_repo'] == base_v, r)

        # ② 改了代码不收尾 → CHANGELOG 追不上（version 是权威预留号，不判 stale）
        wfile(A, 'publish-pipeline/code.js', '// v3\n')
        commit(A, 'feat(管线): 改代码没收尾')
        r = check(A)
        assert_('代码提交未收尾 → changelog stale（能红），version 仍 ok',
                r['status'] == 'stale' and r['version_status'] == 'ok' and r['changelog_status'] == 'stale', r)

        # ③ 数据类提交不计入派生（progress.json 天天被定时任务改写，版本号不许跟着涨）
        B = mkrepo('b')
        wfile(B, 'publish-pipeline/code.js', '// v1\n')
        commit(B, 'feat: 代码')
        do_write(B)
        commit(B, 'chore(收尾): 派生')
        before = read_version_file(B).get('version')
        wfile(B, 'publish-pipeline/progress.json', '{"tick":1}\n')
        commit(B, 'data: 定时任务台账')
        r = check(B)
        assert_('数据类提交（progress.json）不计入 → 仍 ok', r['status'] == 'ok' and r['derived'] == before, r)

        # ④ 仪式提交不计入（历史兼容：chore(版本号) 不许把 r 号顶大）
        wfile(B, 'publish-pipeline/VERSION.json', json.dumps({'version': before}))
        commit(B, 'chore(版本号): 升 %s（历史仪式形态）' % before)
        r = check(B)
        assert_('仪式提交（chore(版本号)）不计入 → 仍 ok', r['status'] == 'ok' and r['derived'] == before, r)

        # ⑤ 跨天回 r1（0912 约定的派生等价物）
        C = mkrepo('c')
        wfile(C, 'publish-pipeline/code.js', '// v1\n')
        commit(C, 'feat: 昨天第一笔', date_iso=yesterday)
        wfile(C, 'publish-pipeline/code.js', '// v2\n')
        commit(C, 'feat: 昨天第二笔', date_iso=yesterday)
        _, sigC = collect(C)
        assert_('昨天 2 笔信号 → HEAD 派生 = 昨天-r2', derive_head(sigC) == yesterday.replace('-', '.') + '-r2', derive_head(sigC))
        wfile(C, 'publish-pipeline/code.js', '// v3\n')
        commit(C, 'feat: 今天第一笔', date_iso=today)
        _, sigC = collect(C)
        assert_('今天新提交 → HEAD 派生翻到 今天-r1（跨天回 r1）', derive_head(sigC) == today.replace('-', '.') + '-r1', derive_head(sigC))

        # ⑥ CHANGELOG 手改 → bad（派生物不许手改）
        D = mkrepo('d')
        wfile(D, 'publish-pipeline/code.js', '// v1\n')
        commit(D, 'feat: 代码')
        do_write(D)
        commit(D, 'chore(收尾): 派生')
        p = os.path.join(D, CHANGELOG_REL)
        with io.open(p, 'a', encoding='utf-8') as f:
            f.write('\n手改的一行\n')
        r = check(D)
        assert_('CHANGELOG 被手改 → bad（能红）', r['changelog_status'] == 'bad' and r['status'] == 'bad', r)

        # ⑦ 旧形态 CHANGELOG（无 derive-base）→ bad
        E = mkrepo('e')
        wfile(E, 'publish-pipeline/code.js', '// v1\n')
        wfile(E, CHANGELOG_REL, '# CHANGELOG\n\n## #1\n\n旧手工形态\n')
        wfile(E, VERSION_REL, json.dumps({'version': today.replace('-', '.') + '-r1', 'date': today}))
        commit(E, 'feat: 代码 + 旧形态日志')
        r = check(E)
        assert_('旧手工形态 CHANGELOG → bad（提示切派生）', r['changelog_status'] == 'bad', r)

        # ⑧ 非 git 目录 → skip（新机/整体包降级，不误报）
        F = os.path.join(tmp, 'f')
        os.makedirs(os.path.join(F, 'publish-pipeline'), exist_ok=True)
        wfile(F, VERSION_REL, json.dumps({'version': '2026.10.13-r1', 'date': '2026-10-13'}))
        r = check(F)
        assert_('非 git 仓库 → skip（降级不误报）', r['status'] == 'skip', r)

        # ⑨ 渲染幂等：同一 base 渲两次字节一致（--check 的字节比对靠这条）
        allD, sigD = collect(D)
        t1 = render_changelog(allD, sigD, '2026.10.13-r1', head_hash(D))
        t2 = render_changelog(allD, sigD, '2026.10.13-r1', head_hash(D))
        assert_('渲染幂等（同 base 两次字节一致）', t1 == t2)

        # ⑩ version 格式坏 → bad
        G = mkrepo('g')
        wfile(G, 'publish-pipeline/code.js', '// v1\n')
        wfile(G, VERSION_REL, json.dumps({'version': 'oops', 'date': today}))
        commit(G, 'feat: 代码')
        r = check(G)
        assert_('version 格式坏 → bad（能红）', r['version_status'] == 'bad' and r['status'] == 'bad', r)

        # ⑪ 发版冻结写入：不 +1，tag 名可往返解析
        I = mkrepo('i')
        wfile(I, 'publish-pipeline/code.js', '// v1\n')
        commit(I, 'feat: 代码')
        rv = release_write(I, version='2026.12.07-r99', quiet=True)
        assert_('release_write 返回显式版本', rv == '2026.12.07-r99', rv)
        assert_('release_write 不 +1（在库=指定）', read_version_file(I).get('version') == '2026.12.07-r99', read_version_file(I))
        assert_('release tag 名往返', release_tag_name(rv) == 'release-2026.12.07-r99'
                and parse_release_tag('release-2026.12.07-r99') == '2026.12.07-r99' and parse_release_tag('v1') is None)

        # ⑫ 新旧混排：所有新形态恒大于所有旧形态；旧形态内部按日期再按 r 号
        k_new1 = ver_tuple('2026.12.08.0001')
        k_new2 = ver_tuple('2026.12.09.0002')
        k_old38 = ver_tuple('2026.12.07-r38')
        k_old9 = ver_tuple('2026.12.08-r9')
        assert_('新号 > 任何旧号（r38）', k_new1 > k_old38, (k_new1, k_old38))
        assert_('新号 > 任何旧号（12.08-r9）', k_new1 > k_old9, (k_new1, k_old9))
        assert_('旧号内部：12.08-r9 > 12.07-r38（日期优先）', k_old9 > k_old38, (k_old9, k_old38))
        assert_('新号内部：0002 > 0001（只看全局序号）', k_new2 > k_new1, (k_new2, k_new1))
        assert_('混排取最大 = 新号', max(['2026.12.07-r38', '2026.12.09.0002', '2026.12.08-r9'],
                                        key=ver_tuple) == '2026.12.09.0002')

        # ⑬ 全局序号：跨天不自 1 重置；同号已被发布占用则 +1
        J = mkrepo('j')
        wfile(J, MIGRATION_REL, json.dumps({'schema': 1, 'migrationBaseSeq': 7,
                                            'map': {'2026.12.07-r38': 5, '2026.12.08-r9': 6}}))
        wfile(J, 'publish-pipeline/VERSION.json', json.dumps({'version': '2026.12.08-r9', 'date': '2026-12-08'}))
        assert_('旧号迁移：首个新号 = migrationBaseSeq（0007）',
                next_new_version(J, today='2026-12-08') == '2026.12.08.0007',
                next_new_version(J, today='2026-12-08'))
        # 模拟已发布 0007（本地包名），下一号必须 0008，且换天后仍 0009（不重置）
        wfile(J, '发布更新包/PublishCenter-update-2026.12.08.0007.zip', '')
        assert_('已发 0007 → 下一号 0008', next_new_version(J, today='2026-12-08') == '2026.12.08.0008',
                next_new_version(J, today='2026-12-08'))
        assert_('跨天不重置：次日仍按全局序号（0008，不回 0001）',
                next_new_version(J, today='2026-12-09') == '2026.12.09.0008',
                next_new_version(J, today='2026-12-09'))
        assert_('跨天不重置：再下一日继续（仍是 0008，直到 0008 被发布占用）',
                next_new_version(J, today='2026-12-10') == '2026.12.10.0008',
                next_new_version(J, today='2026-12-10'))

        # ⑭ 失败回退不影响序号：号只由「已发布产物」决定；产物回滚后同一个号还会被重新分配
        K = mkrepo('k')
        wfile(K, '发布更新包/PublishCenter-update-2026.12.08.0007.zip', '')
        first = next_new_version(K, today='2026-12-08')
        # 模拟一次失败发版回退：tag/包/LATEST 都撤掉（VERSION.json 预留号保留）
        wfile(K, 'publish-pipeline/VERSION.json', json.dumps({'version': first, 'date': today}))
        os.remove(os.path.join(K, '发布更新包', 'PublishCenter-update-2026.12.08.0007.zip'))
        again = next_new_version(K, today='2026-12-08')
        assert_('发版失败回退 → 序号不被跳过（沿用 0008）', first == again == '2026.12.08.0008', (first, again))

        # ⑮ release tag 两代形态都能往返
        assert_('release tag 接受新形态', parse_release_tag('release-2026.12.08.0007') == '2026.12.08.0007')
        assert_('release tag 拒绝乱形态', parse_release_tag('release-2026.12.08') is None)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print('\n--selftest %d/%d' % (passed, passed + failed))
    return 2 if failed else 0


def main():
    ap = argparse.ArgumentParser(description='版本号（日期+全局序号）与 CHANGELOG 从 git 历史派生（正本规则见文件头注）')
    ap.add_argument('--repo', default=ROOT_DEFAULT)
    ap.add_argument('--share-root', default='', help='共享位根（让取号把共享位 LATEST/包名也算进已知最大值）')
    ap.add_argument('--write', action='store_true', help='收尾写入 VERSION.json + CHANGELOG.md（绝不提交）')
    ap.add_argument('--pending-signal', action='store_true',
                    help='配合 --write：本次收尾提交含待提交的信号改动（仅作文案提示）')
    ap.add_argument('--release-write', action='store_true',
                    help='发版冻结写入：VERSION.json=显式版本或 next_new_version()')
    ap.add_argument('--release-version', default='', help='配合 --release-write：显式冻结版本')
    ap.add_argument('--check', action='store_true', help='校验在库版本与 CHANGELOG 最新')
    ap.add_argument('--json', action='store_true', help='--check 输出 JSON（check_version_freshness.js 消费）')
    ap.add_argument('--recent', type=int, default=0, metavar='N', help='打印最近 N 笔信号提交摘要')
    ap.add_argument('--selftest', action='store_true')
    a = ap.parse_args()

    if a.selftest:
        sys.exit(selftest())
    repo = os.path.abspath(a.repo)
    share_root = os.path.abspath(a.share_root) if a.share_root else None
    if a.recent:
        sys.exit(recent(repo, a.recent))
    if a.write:
        sys.exit(write(repo, pending_signal=a.pending_signal))
    if a.release_write:
        v = release_write(repo, version=a.release_version or None, share_root=share_root)
        sys.exit(0 if v else 1)
    if a.check:
        r = check(repo)
        if a.json:
            print(json.dumps(r, ensure_ascii=False, indent=2))
        else:
            tag = {'ok': '[OK]', 'skip': '[SKIP]', 'ahead': '[WARN]', 'stale': '[NG]', 'bad': '[NG]'}[r['status']]
            print('%s   版本校验：%s（在库 %s / 参照 %s）' % (tag, r['status'], r['in_repo'] or '?', r['derived'] or '?'))
            print('       version=%s changelog=%s' % (r['version_status'], r['changelog_status']))
            if r['reason']:
                print('       ' + r['reason'])
            if r['fix']:
                print('       修复：' + r['fix'])
        sys.exit(0 if r['status'] in ('ok', 'skip', 'ahead') else 1)
    # 默认只读：打印派生结果与在库值对比
    if not is_repo(repo):
        print('不是 git 仓库：', repo)
        sys.exit(1)
    allc, signal = collect(repo)
    if signal is None:
        print('git 不可用')
        sys.exit(1)
    vf = read_version_file(repo) or {}
    ritual_n = sum(1 for c in allc if is_ritual(c['subject']))
    print('仓库        :', repo)
    print('全部提交    : %d 笔（信号 %d / 仪式 %d，仪式占 %.1f%%）'
          % (len(allc), len(signal), ritual_n, 100.0 * ritual_n / len(allc) if allc else 0))
    print('旧形态派生  :', derive_head(signal) or '(无信号提交)')
    print('下一个版本号:', next_new_version(repo, share_root=share_root))
    print('已发布最大  :', max_released_version(repo, share_root) or '(无)')
    print('在库 VERSION:', vf.get('version', '(读不到)'))
    sys.exit(0)


if __name__ == '__main__':
    main()
