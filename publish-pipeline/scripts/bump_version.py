#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""bump_version.py —— 按 0908 升号约定就地升 VERSION.json（开发机专用小工具，防手改漂移）

⚠ **1013 已退役（就地标注，禁新旧并存）**：版本号与 CHANGELOG 改由 `gen_release.py` 从 git 历史**派生**
  （收尾＝`wrapup.py` 一条命令；派生规则正本＝gen_release.py 头注）。退役原因＝手工升号仪式：
  全仓 895 笔提交里 288 笔（32.2%）是纯仪式（升号+重导出 CHANGELOG），"改了什么"被抄 4 份照样漂。
  本脚本保留只为**恢复历史形态**与 `--selftest`；对派生形态的 VERSION.json（无 changes 数组）它会
  **拒绝执行**（护栏在 legacy_refused()），防止复活 changes 字段或用旧形态覆盖派生 CHANGELOG.md。

约定（0912 用户明确，1013 起由派生规则等价承接）：版本号 = `<当天日期>-r<当天第几批改动>`，即**每天从 r1 重数**。
  · date 字段已是今天 → r 号 +1
  · date 字段不是今天（跨天第一批）→ r 号回到 r1
  · 同时把 date 字段写成今天
为什么要有这个脚本：0911~0912 两次手改都漂了（一次前缀日期没翻、一次按跨天连续数到 r16），
  机器算比人记可靠（呼应 0908 元规则：可判定的硬规则尽量落脚本）。

⚠ 0921 起：**升号即提交**（用户定）。此前升号与提交是分离的两步，第二步靠自觉——0921 实测
  当天 r1~r9 九次升号**一次都没提交**（VERSION.json 停在 09-20 的最后一次提交），后续会话
  又因为「看见 dirty 就以为有会话在途」全部让路，形成孤儿。现在默认写完就把 VERSION.json
  单独提交（一笔台账提交，正合「台账单独成一次」的既有约定）；`--no-commit` 保留旧行为。

用法：
  python scripts/bump_version.py --text "【一句话变更摘要】"        # ASCII 摘要可直接传
  python scripts/bump_version.py --file 临时文件/change.txt        # 中文摘要走 UTF-8 文件（避免 cmd GBK 截断）
  python scripts/bump_version.py --dry-run [--text ...]            # 只看会升成什么，不落盘
  python scripts/bump_version.py --no-commit --file ...            # 只写文件不提交（旧行为）
  python scripts/bump_version.py --changelog [--dry-run]           # 只按当前 VERSION.json 重生成根目录 CHANGELOG.md
  python scripts/bump_version.py --selftest                        # 自测（版本号算术 + 临时仓库提交）
不传摘要 = 只升号（一般不要这样，changes 是唯一的变更日志）。

⚠ --changelog 是**独立模式**：读 VERSION.json 生成 CHANGELOG.md，**不升号、不写 VERSION.json、不提交**
  （0922 加：CHANGELOG.md 此前没有任何写入者，头部的版本号/条数一路停在 0916 首次导出那份）。
  升号后再刷新日志就顺序跑两次：先 `--text …`（会提交 VERSION.json），再 `--changelog`（只写 md）。
  输出幂等：同一份 VERSION.json 跑两次字节一致。
"""
import sys, os, io, json, argparse, datetime, re, subprocess, shutil, tempfile

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
V = os.path.join(ROOT, 'publish-pipeline', 'VERSION.json')
# CHANGELOG.md 与 VERSION.json 同级约定：VERSION.json 的上两级目录（= 工作空间根）下的 CHANGELOG.md。
# --path 自测指向临时 VERSION.json 时，日志也跟着落到那个临时根，不会碰真实工作空间那份。
CHANGELOG_NAME = 'CHANGELOG.md'


def changelog_path_for(vpath):
    return os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(vpath))), CHANGELOG_NAME)


def render_changelog(d, vpath):
    """把 VERSION.json 的 changes 渲染成 CHANGELOG.md 全文（纯函数，字节可复现）。

    格式与 0916 首次导出的那份逐字对齐：抬头 3 行说明 > 当前版本行 > `---` > 逐条 `## #N` + 空行 + 正文。
    changes 数组是**最新在前**（bump_version 用 `[text] + changes` 头插）⇒ #1 = 最新、#N = 最早。
    ⚠ 抬头的「N KB / N 条」由本函数按 VERSION.json 现算，别写死：写死的数必然漂（0916 那句
    "85 KB / 127 条" 一直挂到 0922、而文件已 214 条，就是没有写入者的直接后果）。
    """
    changes = [str(x) for x in (d.get('changes') or [])]
    n = len(changes)
    try:
        kb = int(round(os.path.getsize(vpath) / 1024.0))
    except OSError:
        kb = 0
    head = '\n'.join([
        '# CHANGELOG',
        '',
        '> 0916 从 `publish-pipeline/VERSION.json` 的 `changes` 字段导出（纯新增，VERSION.json 字段结构未动）。',
        '> 为什么导出：VERSION.json 已 %d KB / %d 条、每次升号 +0.7 KB，'
        '而它同时被 selfcheck / server.js / make_update_package / tidy_workspace 四个读者按固定结构解析'
        '——把历史挪出来只读、把结构留给机器。' % (kb, n),
        '> **写入仍走 `bump_version.py`**（它会继续往 VERSION.json 的 changes 追加），'
        '本文件是导出快照，不参与运行时。**本文件由 `bump_version.py --changelog` 重新生成，请勿手改。**',
        '',
        '当前版本：**%s**（%s），共 %d 条变更记录。' % (d.get('version', ''), d.get('date', ''), n),
        '',
        '---',
    ])
    body = '\n\n'.join('## #%d\n\n%s' % (i, t) for i, t in enumerate(changes, 1))
    return head + '\n\n' + body + '\n'


def regen_changelog(vpath, dry_run=False):
    """--changelog 的实现：只写 CHANGELOG.md，绝不碰 VERSION.json、绝不提交。"""
    d = json.load(open(vpath, encoding='utf-8'))
    out = changelog_path_for(vpath)
    text = render_changelog(d, vpath)
    old = None
    if os.path.isfile(out):
        old = open(out, 'rb').read()
    same = (old == text.encode('utf-8'))
    print('数据源      :', vpath)
    print('版本        : %s（%s）  changes: %d 条' % (d.get('version', ''), d.get('date', ''), len(d.get('changes') or [])))
    print('目标        :', out, '（%d 字节）' % len(text.encode('utf-8')))
    if same:
        print('(内容与现有文件一致，无需改写)')
        return 0
    if dry_run:
        print('(--dry-run 未写入)')
        return 0
    with open(out, 'w', encoding='utf-8', newline='') as f:
        f.write(text)
    print('已写入 CHANGELOG.md（未改动 VERSION.json，未提交任何文件）')
    return 0


def legacy_refused(path):
    """1013 退役护栏：VERSION.json 无 changes 字段 = 已是派生形态 → 拒绝手工升号/旧形态重导出。
    读不到文件返回 False（交给后面的 json.load 按原路径报错，别把"文件坏了"误报成"已退役"）。"""
    try:
        return 'changes' not in json.load(open(path, encoding='utf-8'))
    except Exception:
        return False


def next_version(old_ver, old_date, today):
    """版本号算术：同日 r+1、跨天回 r1。返回 (new_ver, same_day)。"""
    same_day = (old_date == today)
    m = re.match(r'^(\d{4}\.\d{2}\.\d{2})-r(\d+)$', old_ver or '')
    rn = (int(m.group(2)) + 1) if (same_day and m) else 1
    return today.replace('-', '.') + '-r%d' % rn, same_day


def _msg_of(new_ver, text):
    head = (text or '').strip().splitlines()[0].strip() if text else ''
    if len(head) > 60:
        head = head[:60] + '…'
    return 'chore(版本号): 升 %s%s' % (new_ver, ('（%s）' % head) if head else '')


def git_exe(root):
    p = os.path.join(root, 'runtime', 'git', 'cmd', 'git.exe')
    return p if os.path.isfile(p) else 'git'


def try_commit(root, new_ver, text):
    """把 VERSION.json 单独提交成台账一笔。返回 (ok, 说明)。失败不抛，交回调用方提示。

    ⚠ 所有 git 调用一律走 `cwd=root`，不用 `-C`——0921 自测实测：git.exe 在 D 盘、
    仓库在 C 盘临时目录时，`-C` + 进程默认 cwd 跨盘会让 git 报
    「path is on mount 'D:', start on mount 'C:'」直接失败。
    """
    g = git_exe(root)
    env = dict(os.environ, GIT_TERMINAL_PROMPT='0')
    ident = ['-c', 'user.name=WorkBuddy', '-c', 'user.email=workbuddy@local', '-c', 'commit.gpgsign=false']
    try:
        r = subprocess.run([g, 'rev-parse', '--is-inside-work-tree'],
                           cwd=root, capture_output=True, text=True, timeout=20, env=env)
        if r.returncode != 0:
            return False, '本机不是 git 仓库或 git 不可用（新机降级属正常）'
        rel = 'publish-pipeline/VERSION.json'   # 固定相对路径（V 是真实工作空间路径，自测指向临时仓库时不能拿它算 relpath）
        subprocess.run([g, 'add', '--', rel], cwd=root, capture_output=True, text=True, timeout=20, env=env)
        c = subprocess.run([g] + ident + ['commit', '-q', '-m', _msg_of(new_ver, text), '--', rel],
                           cwd=root, capture_output=True, text=True, timeout=60, env=env)
        if c.returncode != 0:
            return False, ((c.stdout or '') + (c.stderr or '')).strip().splitlines()[0][:120] if (c.stdout or c.stderr) else 'git commit 失败'
        h = subprocess.run([g, 'log', '-1', '--format=%h', '--', rel],
                           cwd=root, capture_output=True, text=True, timeout=20, env=env)
        return True, (h.stdout or '').strip() or 'ok'
    except Exception as e:  # git 缺失 / 超时等
        return False, str(e)[:120]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--text', default='')
    ap.add_argument('--file', default='')
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--no-commit', action='store_true', help='只写 VERSION.json、不自动提交（0912~0921 的旧行为）')
    ap.add_argument('--changelog', action='store_true',
                    help='只按当前 VERSION.json 重新生成根目录 CHANGELOG.md（不升号、不写 VERSION.json、不提交）')
    ap.add_argument('--selftest', action='store_true')
    ap.add_argument('--path', default='', help=argparse.SUPPRESS)  # 自测用：指向临时 VERSION.json
    a = ap.parse_args()

    if a.selftest:
        return selftest()

    path = a.path or V
    # 1013 退役护栏（--selftest 之外一律先过）：派生形态的 VERSION.json 不许被本脚本碰——
    # 升号会复活 changes 字段、--changelog 会用旧形态覆盖派生 CHANGELOG.md，两套机制并存必互相打脸。
    if legacy_refused(path):
        print('❌ bump_version.py 已于 1013 退役：VERSION.json 是派生形态（无 changes 数组），拒绝手工升号/旧形态重导出。')
        print('   收尾＝runtime\\python\\python.exe publish-pipeline\\scripts\\wrapup.py（派生写入 VERSION.json+CHANGELOG.md 并打印一笔提交指令）')
        print('   派生规则正本＝publish-pipeline\\scripts\\gen_release.py 头注；校验＝gen_release.py --check（selfcheck「1c」接线）。')
        sys.exit(1)
    # --changelog：独立模式，先于一切写操作返回（绝不升号、绝不写 VERSION.json、绝不提交）
    if a.changelog:
        if a.text or a.file:
            print('[i] --changelog 只重生成 CHANGELOG.md，忽略 --text/--file；要升号请单独跑一次（不带 --changelog）。')
        return regen_changelog(path, dry_run=a.dry_run)
    # --path 自测时 root = VERSION.json 的上两级（模拟工作空间根）
    root = ROOT if not a.path else os.path.dirname(os.path.dirname(os.path.abspath(a.path)))

    d = json.load(open(path, encoding='utf-8'))
    today = datetime.datetime.now().strftime('%Y-%m-%d')
    old_ver, old_date = d.get('version', ''), d.get('date', '')
    new_ver, same_day = next_version(old_ver, old_date, today)

    text = a.text
    if a.file:
        text = open(a.file, encoding='utf-8').read().strip()

    print('今天        :', today, '（' + ('同一批日，r+1' if same_day else '跨天，r 回到 r1') + '）')
    print('原版本      :', old_ver, '/', old_date)
    print('新版本      :', new_ver, '/', today)
    if re.match(r'^(\d{4}\.\d{2}\.\d{2})-r(\d+)$', old_ver or '') and old_date and old_date != re.match(r'^(\d{4}\.\d{2}\.\d{2})-r(\d+)$', old_ver).group(1).replace('.', '-'):
        print('⚠ 原文件本身就不一致（前缀日期 ≠ date 字段），本次已一并纠正')
    if a.dry_run:
        print('(--dry-run 未写入)')
        return
    d['version'], d['date'] = new_ver, today
    if text:
        d['changes'] = [text] + list(d.get('changes') or [])
    json.dump(d, open(path, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    print('已写入 VERSION.json', ('（并追加 changes）' if text else '（未提供摘要，changes 未变）'))

    if a.no_commit:
        print('[i] --no-commit：未自动提交——收尾时务必自己提交 publish-pipeline/VERSION.json')
        return
    ok, note = try_commit(root, new_ver, text)
    if ok:
        print('已提交      : VERSION.json（台账单独一笔，%s）' % note)
    else:
        print('[⚠] 自动提交未完成：%s' % note)
        print('    请手工执行：git -C "%s" add -- publish-pipeline/VERSION.json && git -C "%s" commit -m "chore(版本号): 升 %s" -- publish-pipeline/VERSION.json' % (root, root, new_ver))


def selftest():
    pass_n = 0
    fail = 0

    def assert_(name, cond, got=''):
        nonlocal pass_n, fail
        if cond:
            pass_n += 1
            print('  [OK]   ' + name)
        else:
            fail += 1
            print('  [NG]   ' + name + ' —— 实测 ' + repr(got))

    # ① 版本号算术
    assert_('同日 r+1', next_version('2026.09.21-r9', '2026-09-21', '2026-09-21')[0] == '2026.09.21-r10')
    assert_('跨天回 r1', next_version('2026.09.20-r21', '2026-09-20', '2026-09-21')[0] == '2026.09.21-r1')
    assert_('旧格式/空 → r1', next_version('', '', '2026-09-21')[0] == '2026.09.21-r1')
    assert_('同日但版本前缀日期坏 → r1（不跟着坏号涨）', next_version('oops', '2026-09-21', '2026-09-21')[0] == '2026.09.21-r1')
    # ② 提交信息
    assert_('提交信息取摘要首行并截断', _msg_of('2026.09.21-r10', '第一行\n第二行').startswith('chore(版本号): 升 2026.09.21-r10（第一行）'))
    assert_('超长摘要截断到 60 字', _msg_of('2026.09.21-r10', 'x' * 100).endswith('…）'))

    # ②' 1013 退役护栏：派生形态（无 changes）必须被拒；旧形态放行（历史恢复用）
    _gd = tempfile.mkdtemp(prefix='bumpguard-')
    try:
        p_new = os.path.join(_gd, 'derived.json')
        json.dump({'version': '2026.10.13-r1', 'date': '2026-10-13'}, open(p_new, 'w', encoding='utf-8'))
        assert_('派生形态（无 changes）→ 护栏拒绝（能红）', legacy_refused(p_new) is True)
        p_old = os.path.join(_gd, 'legacy.json')
        json.dump({'version': '2026.09.20-r21', 'date': '2026-09-20', 'changes': []}, open(p_old, 'w', encoding='utf-8'))
        assert_('旧形态（有 changes）→ 放行（历史恢复用）', legacy_refused(p_old) is False)
        assert_('读不到的文件 → 放行交原报错路径（不误报退役）', legacy_refused(os.path.join(_gd, 'nope.json')) is False)
    finally:
        shutil.rmtree(_gd, ignore_errors=True)

    # ③ 临时仓库里跑一次真提交（git 不可用则记为跳过）
    g = git_exe(ROOT)
    tmp = tempfile.mkdtemp(prefix='bumpselftest-')
    try:
        repo = os.path.join(tmp, 'r')
        os.makedirs(os.path.join(repo, 'publish-pipeline'))
        env = dict(os.environ, GIT_TERMINAL_PROMPT='0')
        ident = ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false']
        r0 = subprocess.run([g, 'init', '-q', '-b', 'main'], cwd=repo, capture_output=True, text=True, env=env)
        if r0.returncode != 0:
            print('  [SKIP] git 不可用，跳过真提交自测：%s' % (r0.stderr or '').strip()[:80])
        else:
            vpath = os.path.join(repo, 'publish-pipeline', 'VERSION.json')
            json.dump({'version': '2026.09.20-r21', 'date': '2026-09-20', 'changes': []},
                      open(vpath, 'w', encoding='utf-8'))
            subprocess.run([g] + ident + ['add', '-A'], cwd=repo, capture_output=True, env=env)
            subprocess.run([g] + ident + ['commit', '-q', '-m', 'base'], cwd=repo, capture_output=True, env=env)
            # 调 main 等价路径：写 + 提交
            d = json.load(open(vpath, encoding='utf-8'))
            today = datetime.datetime.now().strftime('%Y-%m-%d')
            new_ver, _ = next_version(d.get('version'), d.get('date'), today)
            d['version'], d['date'] = new_ver, today
            json.dump(d, open(vpath, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
            ok, note = try_commit(repo, new_ver, '自测摘要')
            assert_('临时仓库：写完即提交成功', ok, note)
            st = subprocess.run([g, 'status', '--porcelain', '--', 'publish-pipeline/VERSION.json'],
                                cwd=repo, capture_output=True, text=True, env=env)
            assert_('提交后 VERSION.json 干净', not (st.stdout or '').strip(), st.stdout)
            lg = subprocess.run([g, 'log', '-1', '--format=%s'], cwd=repo, capture_output=True, text=True, env=env)
            assert_('提交信息形如 chore(版本号): 升 …', (lg.stdout or '').startswith('chore(版本号): 升 '), lg.stdout)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print('\n--selftest %d/%d' % (pass_n, pass_n + fail))
    sys.exit(2 if fail else 0)


if __name__ == '__main__':
    main()
