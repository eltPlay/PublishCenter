#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_disabled_platforms.py —— 「平台停用登记」机器闸（0924 立）

为什么要有它：企业×平台的停用是**运营事实**（账号被封禁、客户叫停、平台政策变化），
代码里看不出来，`auth-manager/auth-state/*.json` 也照旧显示 `authorized`
（平台封禁不反映在该层）⇒ 少了这道闸，任何一次会话都可能照旧口径把稿子写出来、发出去
（0924 示例企业B B站账号被封禁一年就是这一类：当天上午管线还发得好好的）。

判据（单源＝`publish-pipeline/references/disabled-platforms.json` 的 `entries`）：
  命中「企业 × 平台」且日期落在 [from, until] 区间内 ⇒ **error**（拦整批，不许转批次/不许发稿）；
  日期 > until ⇒ 只报 ⚠（登记已到期，需人工确认是否恢复），不判错；
  日期 < from ⇒ 不看（历史稿不算违规——本闸防的是未来批次，不是追溯）。

扫描面（两个时点都覆盖）：
  ① `产物库/文档/*.md`              —— frontmatter 的 `enterprise` + `platform`（写稿时点）
  ② `publish-pipeline/input/*.json` —— items 的 `enterprise` + `platforms[]`（转批次时点）

⚠ **日期取不到会按违规处理（保守侧，别误读成「闸坏了」）**：批次日期依次取 `items[].date` → 文件名里的
  8 位/6 位日期；两处都取不到 ⇒ 当作「属于所查日期」⇒ 只要该「企业×平台」落在停用窗内就判红。
  1015 加「示例企业A×B站」条目后，`input/` 里 6 份 **4 位 MMDD 老命名**的历史批次（`example_a-0914-7p.json`、
  `example_a-bili-pub1.json` 这类，其实是 9 月发的、早于 `from`）就把这道闸**长期判红**，看着像误伤。
  **正解＝给它们补一个可解析的日期前缀，不是放宽判据**：沿用本目录既有约定
  `_stale-<6位日期>-<原名>`（原名整段保留，便于按老名字 grep 回来），1015 已把那 6 份这样改名。
  新批次一律用 `md2batch.py` 的 `example_a-<YYMMDD>-*.json` 命名（6 位日期可解析）就不会再撞上。

用法：
  runtime\\python\\python.exe publish-pipeline\\scripts\\check_disabled_platforms.py            # 只看今天
  ... --date 20260925     # 看指定日（只扫该日期的稿件与批次）
  ... --all               # 扫全部日期（审计用，历史命中会一并列出）
  ... --selftest          # 自测（9 例正反用例）
退出码：0＝无违规；1＝有违规；2＝用法/环境错误
"""
import io
import json
import os
import re
import sys

sys.stdout.reconfigure(encoding='utf-8')

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
REGISTRY = os.path.join(ROOT, 'publish-pipeline', 'references', 'disabled-platforms.json')
DOC_DIR = os.path.join(ROOT, '产物库', '文档')
from docscan import iter_doc_md      # noqa: E402 —— 按 企业/月份 两层找稿，见 docscan.py
INPUT_DIR = os.path.join(ROOT, 'publish-pipeline', 'input')

# ⚠ 两种日期写法都要认：稿件文件名与 frontmatter 用 8 位（…-20260924.md / 2026-09-24），
#   而**批次 JSON 的文件名用 6 位**（example_b-260925-bilibili.json，见定时任务第九节②的命名）。
#   只认 8 位会让批次的日期判成 None ⇒ 被当成「无日期⇒按在查日期处理」而误纳入/误排除（0924 踩到）。
RE8_DASH = re.compile(r'(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)')
RE8 = re.compile(r'(?<!\d)(\d{4})(\d{2})(\d{2})(?!\d)')
RE6 = re.compile(r'(?<!\d)(\d{2})(\d{2})(\d{2})(?!\d)')   # YYMMDD → 20YY


def norm_date(s):
    """'20260924' / '2026-09-24' / '…-20260924.md' / 'example_b-260925-x.json' → 'YYYY-MM-DD'；取不到 None。

    校验到月/日，避免把长数字串（如 cv 号 53158767）误当日期。
    """
    if not s:
        return None
    t = str(s).replace('_', '-')
    for rx, yfix in ((RE8_DASH, 0), (RE8, 0), (RE6, 2000)):
        for m in rx.finditer(t):
            # ⚠ yfix 只加在「年」上：加错到月份上会让 6 位日期永远判不过（0924 自测抓到）
            y = int(m.group(1)) + yfix
            mo, d = int(m.group(2)), int(m.group(3))
            if 2000 <= y <= 2100 and 1 <= mo <= 12 and 1 <= d <= 31:
                return '%04d-%02d-%02d' % (y, mo, d)
    return None


def load_entries(path=REGISTRY):
    with io.open(path, encoding='utf-8') as f:
        data = json.load(f)
    return data.get('entries', [])


def parse_md(path):
    """→ (frontmatter dict, 正文)。只认开头 --- 包起来的 YAML 段（与 md2batch 同形）。"""
    txt = io.open(path, encoding='utf-8', errors='replace').read()
    m = re.match(r'^\ufeff?---\s*\r?\n(.*?)\r?\n---\s*\r?\n', txt, re.S)
    if not m:
        return {}, txt
    fm = {}
    for line in m.group(1).splitlines():
        if ':' in line:
            k, v = line.split(':', 1)
            fm[k.strip()] = v.strip()
    return fm, txt[m.end():]


def match_platform(entry, *, key=None, label=None, text=None):
    """平台是否命中该条登记：key 精确、label 含标签、text（文件名）含标签。"""
    if key and key == entry['platform']:
        return True
    labels = entry.get('labels') or []
    if label and any(lb and lb in label for lb in labels):
        return True
    if text and any(lb and lb in text for lb in labels):
        return True
    return False


def in_range(entry, date):
    """→ 'in' / 'expired' / 'before'"""
    if entry.get('from') and date < entry['from']:
        return 'before'
    if entry.get('until') and date > entry['until']:
        return 'expired'
    return 'in'


def _skip_name(name):
    """只跳过「已让路」与隐藏件：`_stale-*` 是明确搁置的残留（改名让路约定，别反复报红）。

    ⚠ 其余 `_` 开头的中间产物**照扫**（如 `_example_b-260924-all.json` 那种全量 dump ——
    停用组合若只藏在全量里没拆出去，这里正是唯一能抓到的地方）。
    """
    return name.startswith('_stale-') or name.startswith('.')


def scan(entries, doc_dir=DOC_DIR, input_dir=INPUT_DIR, only_date=None, all_dates=False):
    """→ (errors, warns)；每条为可读字符串。"""
    errors, warns = [], []

    # ① 稿件
    if os.path.isdir(doc_dir):
        # 1101 起产物按「企业/YYYY-MM」分层：listdir 只扫第一层会在归档后整段失效（门禁静默放行），
        # 故走 docscan；include_ops=True 保持归档前的覆盖面（运营文档原本也平铺在第一层）。
        for _p in iter_doc_md('*.md', doc_dir=doc_dir, include_ops=True):
            name = _p.name
            if _skip_name(name):
                continue
            path = str(_p)
            fm, _ = parse_md(path)
            ent = fm.get('enterprise') or ''
            date = norm_date(fm.get('date')) or norm_date(name)
            if not date:
                continue
            if not all_dates and only_date and date != only_date:
                continue
            for e in entries:
                hit_ent = (e['enterprise'] == ent) or (not ent and e['enterprise'] in name)
                if not hit_ent:
                    continue
                if not match_platform(e, label=fm.get('platform') or '', text=name):
                    continue
                st = in_range(e, date)
                msg = ('%s ｜ %s × %s ｜ %s' % (name, e['enterprise'], e.get('labels', [e['platform']])[0], e.get('reason', '')))
                if st == 'in':
                    errors.append('稿件命中停用登记：' + msg)
                elif st == 'expired':
                    warns.append('停用登记已到期（%s 止），需人工确认是否恢复：%s' % (e.get('until'), msg))

    # ② 批次 JSON
    if os.path.isdir(input_dir):
        for name in sorted(os.listdir(input_dir)):
            if not name.endswith('.json') or _skip_name(name):
                continue
            path = os.path.join(input_dir, name)
            try:
                data = json.load(io.open(path, encoding='utf-8'))
            except Exception as ex:
                warns.append('批次 JSON 读不动（跳过）：%s（%s）' % (name, str(ex)[:60]))
                continue
            items = data if isinstance(data, list) else [data]
            fdate = norm_date(name)
            if not all_dates and only_date and fdate and fdate != only_date:
                continue
            for it in items:
                if not isinstance(it, dict):
                    continue
                ent = it.get('enterprise') or ''
                keys = it.get('platforms') or ([it['platform']] if it.get('platform') else [])
                if isinstance(keys, str):
                    keys = [keys]
                date = norm_date(it.get('date')) or fdate or only_date or ''
                for e in entries:
                    hit_ent = (e['enterprise'] == ent) or (not ent and e['enterprise'] in name)
                    if not hit_ent:
                        continue
                    if not any(match_platform(e, key=str(k).lower(), label=str(k), text=name) for k in keys):
                        continue
                    st = in_range(e, date) if date else 'in'
                    msg = ('%s ｜ %s × %s ｜ %s' % (name, e['enterprise'], '/'.join(str(k) for k in keys), e.get('reason', '')))
                    if st == 'in':
                        errors.append('批次命中停用登记：' + msg)
                    elif st == 'expired':
                        warns.append('停用登记已到期（%s 止），需人工确认是否恢复：%s' % (e.get('until'), msg))
    return errors, warns


def selftest():
    import shutil
    import tempfile
    base = tempfile.mkdtemp(prefix='dsabl_')
    doc = os.path.join(base, '文档'); inp = os.path.join(base, 'input')
    os.makedirs(doc); os.makedirs(inp)

    def md(name, ent, plat, date):
        io.open(os.path.join(doc, name), 'w', encoding='utf-8', newline='').write(
            '---\r\ntitle: T\r\nplatform: %s\r\ndate: %s\r\nenterprise: %s\r\nimages: a.jpg, b.jpg, c.jpg\r\n---\r\n\r\n# t\r\n'
            % (plat, date, ent))

    def bj(name, ent, keys):
        io.open(os.path.join(inp, name), 'w', encoding='utf-8').write(
            json.dumps([{'title': 'T', 'enterprise': ent, 'platforms': keys}], ensure_ascii=False))

    md('示例企业B-x-B站专栏1-20260924.md', '示例企业B', 'B站专栏', '2026-09-24')
    md('示例企业B-x-B站专栏1-20260925.md', '示例企业B', 'B站专栏', '2026-09-25')
    md('示例企业B-x-B站专栏1-20260923.md', '示例企业B', 'B站专栏', '2026-09-23')   # 早于 from
    md('示例企业A-x-B站专栏1-20260925.md', '示例企业A', 'B站专栏', '2026-09-25')            # 别的企业
    md('示例企业B-x-微博1-20260925.md', '示例企业B', '微博', '2026-09-25')          # 别的平台
    md('链接汇总-20260925.md', '', '', '2026-09-25')                                      # 非稿件（无 platform）
    md('示例企业B-x-B站专栏1-20270925.md', '示例企业B', 'B站专栏', '2027-09-25')     # 过期
    bj('example_b-260925-bilibili.json', '示例企业B', ['bilibili'])
    bj('example_b-260924-bilibili.json', '示例企业B', ['bilibili'])
    bj('example_b-260925-weibo.json', '示例企业B', ['weibo'])
    bj('_stale-20260925-parked-bilibili.json', '示例企业B', ['bilibili'])   # 已让路 → 不报

    entries = [{
        'enterprise': '示例企业B', 'platform': 'bilibili',
        'labels': ['B站专栏', 'B站', '哔哩哔哩', 'bilibili'],
        'from': '2026-09-24', 'until': '2027-09-24', 'reason': '账号被封禁一年',
    }]

    cases = []
    e, w = scan(entries, doc, inp, only_date='2026-09-25')
    cases.append(('0925 当天：2 命中（B站稿 + 0925 的 bilibili 批次）', len(e) == 2))
    cases.append(('0925 当天：别的企业/平台/非稿件不命中', all('示例企业A' not in x and '微博' not in x and '汇总' not in x for x in e)))
    e2, _ = scan(entries, doc, inp, only_date='2026-09-24')
    cases.append(('0924 当天：2 命中（**6 位日期**的批次能被判对，不被跨日误纳入）', len(e2) == 2))
    e3, _ = scan(entries, doc, inp, only_date='2026-09-23')
    cases.append(('0923（早于 from）：0 命中，不追溯', len(e3) == 0))
    _, w3 = scan(entries, doc, inp, only_date='2027-09-25')
    cases.append(('2027-09-25（超 until）：报 ⚠ 不判错', len(w3) >= 1))
    e4, _ = scan(entries, doc, inp, all_dates=True)
    cases.append(('--all：命中 0924/0925 两篇稿 + 2 个批次 = 4', len(e4) == 4))
    e5, _ = scan([], doc, inp, only_date='2026-09-25')
    cases.append(('无登记：一切放行', len(e5) == 0))
    cases.append(('日期解析：8 位/带横线/6 位都认，长数字串不误判',
                  norm_date('示例企业B-x-B站专栏1-20260925.md') == '2026-09-25'
                  and norm_date('example_b-260925-bilibili.json') == '2026-09-25'
                  and norm_date('2026-09-25') == '2026-09-25'
                  and norm_date('cv53158767') is None))

    bad = 0
    for name, ok in cases:
        print('%s %s' % ('[OK]  ' if ok else '[FAIL]', name))
        bad += 0 if ok else 1
    shutil.rmtree(base, ignore_errors=True)
    print('\n自测：%s' % ('全部 %d 例通过 ✅' % len(cases) if not bad else '*** %d 例失败 ***' % bad))
    return 1 if bad else 0


def main():
    args = sys.argv[1:]
    if '--selftest' in args:
        return selftest()
    only = None
    if '--date' in args:
        raw = args[args.index('--date') + 1]
        only = norm_date(raw)
        if not only:
            print('*** --date 取不到日期：%s' % raw)
            return 2
    else:
        import time
        only = time.strftime('%Y-%m-%d')

    entries = load_entries()
    errors, warns = scan(entries, only_date=only, all_dates=('--all' in args))

    print('平台停用登记：%d 条（%s）' % (len(entries), REGISTRY))
    for e in entries:
        print('  · %s × %s  [%s ~ %s] %s' % (e['enterprise'], e.get('labels', [e['platform']])[0],
                                             e.get('from'), e.get('until'), e.get('reason', '')))
    print('在查日期：%s%s' % (only, '（--all：扫全部日期）' if '--all' in args else ''))
    for w in warns:
        print('  ⚠ ' + w)
    if errors:
        print('\n❌ 命中 %d 处（停用组合不许转批次、不许发稿）：' % len(errors))
        for x in errors:
            print('  - ' + x)
        return 1
    print('\n✅ 无违规（本日期没有落在停用登记内的稿件/批次）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
