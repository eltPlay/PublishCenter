# -*- coding: utf-8 -*-
"""wrapup.py —— 收尾器：一条幂等命令编排「派生升号 → 提交指令 → 人工项提示 → 提交后校验」（1013 立，交接阶段 2-B）

为什么立：收尾动作散在规则册里靠人/AI 记得（收尾三笔、改后重启 9876、cron prompt 复验 IDENTICAL、
U 盘备份两条、打包前瘦身）——「记得跑仪式」型规则必然被漏（审计 §3 P1，事故史已证明）。能编排成
一条命令的别拆成 N 步靠自觉。**不用 git 钩子**：本仓 .git 不进整体包、跨机不生效（审计 §5 已否决）。

流程（幂等；缺的步骤**显式报错**而非静默跳过）：
  [1] 盘点    git 状态（代码/规则路径）+ gen_release --check 派生一致性
              —— 工作区干净且派生一致 → 报「无需收尾」退 0（重复跑不产生任何写入）
  [2] 派生写入 gen_release --write（VERSION.json 的 version/date + CHANGELOG.md 全量派生）
  [3] 提交指令 打印显式路径的一笔提交命令（**绝不自动提交**——提交边界归调用方：多会话并行是常态，
              脚本分不清哪些文件是"你自己这轮的活"，`git add -A` 会提走别人半成品）
  [4] 人工项   按本轮改动文件触发提示（9876 重启 / cron prompt 复验 / 规则完整性），
              每条都给可直接复制的命令；触发规则表 HINTS 是正本，别在别处抄一份。
              备份已交给计划任务 PublishCenter-BackupAll（backup_all.ps1，每晚 01:00），
              只有日志末行 exit!=0 或超过 36 小时无新日志时才在这里提示人工介入
  [5] --verify 提交后校验：gen_release --check 应转 ok；--full 时再跑全量 selfcheck

用法：
  python scripts/wrapup.py                # 收尾（盘点 → 派生写入 → 打印提交指令与人工项）
  python scripts/wrapup.py --verify       # 提交之后跑：校验派生一致性 + 残留人工项
  python scripts/wrapup.py --verify --full# 同上 + 全量 selfcheck（分钟级）
  python scripts/wrapup.py --tidy         # 收尾前先跑瘦身（tidy_workspace.py --apply，会删文件——须显式要求）
  python scripts/wrapup.py --repo <dir>   # 指定仓库根（默认从自身位置反推，禁写死盘符）
退出码：0=正常（含「无需收尾」） 1=环境不满足或派生失败（显式报错）。
"""
import argparse
from datetime import datetime
import io
import os
import re
import subprocess
import sys

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))       # publish-pipeline/scripts
PIPE = os.path.dirname(HERE)                            # publish-pipeline
ROOT_DEFAULT = os.path.dirname(PIPE)                    # 工作空间根（自反推，不写死）
sys.path.insert(0, HERE)
import gen_release  # noqa: E402  派生逻辑唯一正本，同目录直接 import（不搞第二份实现）

# 人工项触发表（正本）：(改动路径正则, 为什么要做, 可复制命令)
HINTS = [
    (re.compile(r'publish-pipeline[/\\](config\.json|auth-manager[/\\])'),
     '改了 config.json / 授权中心代码 → 必须重启 9876 常驻服务，否则改动不生效（空闲回收器也住在这个进程里）',
     'powershell -NoProfile -ExecutionPolicy Bypass -File "publish-pipeline\\scripts\\install_auth_autostart.ps1" -Restart'),
    (re.compile(r'\.workbuddy[/\\]zcode-backup[/\\]automations|verify_(app|qoder)_cron_prompt|patch_app_cron_prompt|cron[/\\]'),
     '定时任务 prompt / 任务书正本有改动 → 必须重新导出并复验到 IDENTICAL（库内正本与调度器里的实体是两份）',
     'runtime\\python\\python.exe 工具脚本\\verify_app_cron_prompt.py --dump  （应用侧；Qoder 侧＝ verify_qoder_cron_prompt.py）'),
    (re.compile(r'^AGENTS\.md|^规范[/\\]|publish-pipeline[/\\]scripts[/\\](check_|rule-checks|agents_sections)'),
     '规则/门禁文件有改动 → 跑规则完整性与引用一致性（畸形行/必备标记/别名表/孤儿脚本）',
     'runtime\\node\\node.exe publish-pipeline\\scripts\\check_rule_integrity.js  然后  runtime\\node\\node.exe publish-pipeline\\scripts\\check_doc_refs.js'),
    (re.compile(r'publish-pipeline[/\\](index\.js|platforms[/\\]|scripts[/\\]md2batch\.py)'),
     '发布链路主代码有改动 → 建议提交后跑一遍全量体检（35+ 节门禁）',
     'runtime\\node\\node.exe runtime\\selfcheck.js'),
]


def git(repo, args, timeout=60):
    return gen_release.git(repo, args, timeout=timeout)


def dirty_code_files(repo):
    # -c core.quotePath=false: git 默认把非 ASCII 路径转成八进制转义（"\350\247\204…"＝「规范」），
    # [3] 打印的 add 命令照抄必失败（1013 实测，1013b 修）。关掉转义后路径是原样 UTF-8，剥引号无害。
    st = git(repo, ['-c', 'core.quotePath=false', 'status', '--porcelain', '--'] + gen_release.CODE_PATHSPEC) or ''
    files = []
    for ln in st.splitlines():
        if not ln.strip():
            continue
        f = ln[3:].strip().strip('"')
        if ' -> ' in f:
            f = f.split(' -> ').pop()
        files.append(f.replace('\\', '/'))
    return files


BACKUP_LOG = os.path.join('publish-pipeline', 'out', 'backup_all.log')
BACKUP_CMD = 'powershell -NoProfile -ExecutionPolicy Bypass -File "publish-pipeline\\scripts\\backup_all.ps1"'


def backup_all_last_run(repo):
    """Last line of the nightly backup log: (timestamp, exit code) or None.

    backup_all.ps1 writes exactly one line per real run. Reading it is how wrapup stops listing
    backups as a per-commit manual step: only a failed/stale/missing run is worth a human's time.
    """
    path = os.path.join(repo, BACKUP_LOG)
    try:
        with open(path, 'r', encoding='utf-8-sig', errors='replace') as f:
            lines = [ln.strip() for ln in f if ln.strip()]
    except OSError:
        return None
    if not lines:
        return None
    m = re.search(r'^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\b.*\bexit=(\d+)\s*$', lines[-1])
    if not m:
        return ('unparsed', lines[-1])
    return (m.group(1), int(m.group(2)))


def backup_hint(repo):
    st = backup_all_last_run(repo)
    if st is None:
        return ('夜间备份任务 PublishCenter-BackupAll 还没有运行日志 → 先确认任务已注册'
                '（install_backup_all_task.ps1 -Install）或手动补跑一次；成功一次后本提示自动消失',
                BACKUP_CMD)
    when, code = st
    if code != 0:
        return ('夜间备份最近一次未成功（%s，退出码 %d；0/1/2 的判据见 backup_all.ps1 头注）'
                '→ 需要人工介入；成功一次后本提示自动消失' % (when, code), BACKUP_CMD)
    try:
        age = (datetime.now() - datetime.strptime(when, '%Y-%m-%d %H:%M:%S')).total_seconds() / 3600.0
    except ValueError:
        return ('夜间备份日志末行读不出时间（%s）→ 需要人工确认；' % (when,), BACKUP_CMD)
    if age > 36:
        return ('夜间备份最近一次成功是 %s（已 %.0f 小时无新日志，任务停用或机器关机？）'
                '→ 需要人工确认' % (when, age), BACKUP_CMD)
    return None


def hints_for(files, repo):
    out = []
    for pat, why, cmd in HINTS:
        if any(pat.search(f) for f in files):
            out.append((why, cmd))
    h = backup_hint(repo)
    if h:
        out.append(h)
    return out


def print_hints(hints):
    if not hints:
        print('  （本轮改动没有命中任何人工项触发规则）')
        return
    for i, (why, cmd) in enumerate(hints, 1):
        print('  %d) %s' % (i, why))
        for cl in cmd.split('\n'):
            print('     ' + cl)


def dirty_age_report(repo):
    """判龄（正本＝check_dirty_age.js；selfcheck 1c 与 00:00 整理任务共用）：红项点名 + 产物流水账。只报不判负。"""
    script = os.path.join(HERE, 'check_dirty_age.js')
    node = os.path.join(repo, 'runtime', 'node', 'node.exe')
    if not os.path.isfile(script):
        print("  ⚠ 找不到 %s，跳过判龄（selfcheck 1c 仍会查）" % script)
        return
    exe = node if os.path.isfile(node) else 'node'
    try:
        r = subprocess.run([exe, script, '--hours', '6', '--include-products', '--product-hours', '24'],
                           cwd=repo, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=180)
    except Exception as e:
        print('  ⚠ 判龄门跑不起来：%s' % e)
        return
    out = (r.stdout or '').strip() or (r.stderr or '').strip()
    for line in out.splitlines():
        print('  ' + line)
    if '未提交的代码/规则文件' in out and '超阈值 0 个' not in out:
        print('  ↑ 有超过 6h 的代码/规则改动：收尾前当场处理（提交 / 临时文件/pending-*.md 写明等什么 / 明确豁免）')


def do_wrapup(repo, tidy=False):
    if not gen_release.is_repo(repo):
        print('❌ 不是 git 仓库：%s' % repo)
        print('   派生收尾的事实源就是 git 历史；新机请先恢复 .git（见 规范/发布打包与迁移.md「远端与备份」节）或显式跑 gen_release.py --write --repo <仓>')
        return 1
    files = dirty_code_files(repo)
    st = gen_release.check(repo)

    if tidy:
        print('== [0] 瘦身（--tidy 显式要求）==')
        py = sys.executable
        r = subprocess.run([py, os.path.join(HERE, 'tidy_workspace.py'), '--apply'], cwd=repo)
        if r.returncode != 0:
            print('❌ 瘦身失败（退出码 %d）——先修它再收尾，别带着半瘦身状态派生版本' % r.returncode)
            return 1

    print('== [1] 盘点 ==')
    print('  工作区改动的代码/规则文件：%d 个%s' % (len(files), ('（' + '、'.join(files[:6]) + ('…' if len(files) > 6 else '') + '）') if files else ''))
    print('  派生校验现状：%s（在库 %s / HEAD 派生 %s）' % (st['status'], st.get('in_repo') or '?', st.get('derived') or '?'))
    print('  判龄（与 selfcheck 1c 同源；产物只报不判负）：')
    dirty_age_report(repo)

    if not files and st['status'] == 'ok':
        print('✅ 无需收尾：工作区（代码/规则路径）干净，版本与 CHANGELOG 均为最新派生（%s）。' % st.get('in_repo', '?'))
        return 0
    if st['status'] == 'skip':
        print('⚠ 派生校验降级（%s），仍继续收尾写入。' % st.get('reason', ''))

    pending_signal = any(gen_release.is_signal_path(f) for f in files)
    print('== [2] 派生写入（gen_release --write）==')
    if not pending_signal:
        print('   本轮待提交文件不含代码/规则/门禁（仅 docs/chore/记忆/台账）→ 不换号，只留记账')
    rc = gen_release.write(repo, pending_signal=pending_signal)
    if rc != 0:
        print('❌ 派生写入失败——收尾中止（不许带着旧版本号提交）')
        return rc

    print('== [3] 提交指令（wrapup 绝不自动提交——多会话并行，边界只有你知道）==')
    changed = [f for f in files if not f.endswith(('VERSION.json',))] + ['publish-pipeline/VERSION.json', 'CHANGELOG.md']
    print('  runtime\\git\\cmd\\git.exe add -- ' + ' '.join('"%s"' % c for c in dict.fromkeys(changed)))
    print('  runtime\\git\\cmd\\git.exe commit -m "feat/fix/docs(范围): 摘要"')
    print('  ⚠ 只加**你自己这轮动过的**路径（禁 git add -A，会把并行会话的半成品提走）；')
    print('    提交信息：有代码/规则/门禁改动 → 用 feat/fix/refactor/... 信号格式；')
    print('    纯 docs/chore/记忆/产物台账 → 可用 chore(收尾): …（不计信号、不换号；1207 起不再因这类提交漂号）。')

    print('== [4] 人工项（按本轮改动触发；每条都可直接复制）==')
    print_hints(hints_for(files, repo))

    print('== [5] 提交之后 ==')
    print('  校验：runtime\\python\\python.exe publish-pipeline\\scripts\\wrapup.py --verify（应报派生一致；加 --full 连 selfcheck 一起跑）')
    return 0


def do_verify(repo, full=False):
    if not gen_release.is_repo(repo):
        print('❌ 不是 git 仓库：%s —— 校验不了派生一致性' % repo)
        return 1
    st = gen_release.check(repo)
    tag = {'ok': '✅', 'ahead': '⚠', 'stale': '❌', 'bad': '❌', 'skip': '⚠'}[st['status']]
    print('%s 派生一致性：%s（在库 %s / HEAD 派生 %s）' % (tag, st['status'], st.get('in_repo') or '?', st.get('derived') or '?'))
    if st.get('reason'):
        print('   ' + st['reason'])
    if st.get('fix') and st['status'] != 'ahead':
        print('   修复：' + st['fix'])
    dirty = [f for f in (st.get('dirty') or [])]
    if dirty:
        print('⚠ 仍有 %d 个代码/规则文件已改未提交：%s' % (len(dirty), '、'.join(dirty[:5]) + ('…' if len(dirty) > 5 else '')))
        print_hints(hints_for(dirty, repo))
    if st['status'] == 'ahead':
        print('   ℹ ahead＝发版冻结版本高于当前派生（正常：tag 冻结后又有提交，版本号要等下次发版才抬）；不判负')
    rc = 0 if st['status'] in ('ok', 'skip', 'ahead') else 1
    if full:
        print('== 全量 selfcheck（--full）==')
        node = os.path.join(repo, 'runtime', 'node', 'node.exe')
        r = subprocess.run([node if os.path.isfile(node) else 'node', os.path.join(repo, 'runtime', 'selfcheck.js')], cwd=repo)
        rc = rc or (0 if r.returncode == 0 else 1)
    return rc


def main():
    ap = argparse.ArgumentParser(description='收尾器：派生升号 + 提交指令 + 人工项提示（正本规则见文件头注）')
    ap.add_argument('--repo', default=ROOT_DEFAULT)
    ap.add_argument('--verify', action='store_true', help='提交之后跑：校验派生一致性')
    ap.add_argument('--full', action='store_true', help='--verify 时连全量 selfcheck 一起跑')
    ap.add_argument('--tidy', action='store_true', help='收尾前先跑瘦身 tidy_workspace.py --apply（会删文件，须显式要求）')
    a = ap.parse_args()
    repo = os.path.abspath(a.repo)
    if a.verify:
        sys.exit(do_verify(repo, full=a.full))
    sys.exit(do_wrapup(repo, tidy=a.tidy))


if __name__ == '__main__':
    main()
