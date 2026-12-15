# -*- coding: utf-8 -*-
"""session-expiry.py —— 算出各平台登录态的**真实**到期时间，供 9876 卡片「预计到期」显示。

原理（0914 定的证据基础）：Chromium 的 Cookies 表里 `expires_utc` 与 `creation_utc` 是
**明文列**（只有 value 加密），所以不解密也能知道每个 Cookie 何时过期、平台给了多长有效期。
登录态何时失守 = 该平台「认证态关键 Cookie」（auth-manager/auth-cookies.json 配置，
含 cookies 名单与 domains 域名过滤）中 expires_utc 最小的那个 → 最先失守的那个才是瓶颈。

为什么不沿用旧口径「上次检测时间 + 预估天数」：那个日期每点一次「检测」就往后滑，
既不是会话的真实寿命，也和 Cookie 无关（0914 用户反馈「预计到期时间感觉有误」的根因）。

用法：
  python scripts/session-expiry.py --enterprise 示例企业A                 # 输出 JSON（服务端用）
  python scripts/session-expiry.py --enterprise 示例企业A --verbose       # 人读表格
  python scripts/session-expiry.py --enterprise T --profiles-root <dir>  # 测试用合成 profile

输出 status：ok=读到；locked=Cookies 库被活动实例独占（调用方可用 CDP 兜底）；
missing=该平台没有 profile/Cookies 库。
输出 kind：cookie=有明确到期时间（含 expiresAt/cookie/ttlDays）；session=全是会话级 Cookie；
none=列出的关键 Cookie 一个都不在（未登录或登录态不在 Cookie 里）。
"""
import os
import sys
import json
import shutil
import sqlite3
import argparse
import datetime
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PIPE_ROOT = os.path.dirname(HERE)                                   # publish-pipeline/
DEFAULT_PROFILES = os.path.join(PIPE_ROOT, 'profiles')
COOKIE_CFG = os.path.join(PIPE_ROOT, 'auth-manager', 'auth-cookies.json')
EPOCH_1601_TO_1970 = 11644473600                                    # 秒


def load_cookie_cfg():
    with open(COOKIE_CFG, encoding='utf-8') as f:
        raw = json.load(f)
    return {k: v for k, v in raw.items() if not k.startswith('_')}


def read_cookies(db_path):
    """返回 (rows, status)。rows=[(host,name,creation_us,expires_us)]；status=ok|locked"""
    err = None
    try:  # 空闲库：immutable 只读直连，不动原文件
        con = sqlite3.connect('file:%s?mode=ro&immutable=1' % db_path.replace('\\', '/'), uri=True)
        try:
            return con.execute(
                'SELECT host_key, name, creation_utc, expires_utc FROM cookies').fetchall(), 'ok'
        finally:
            con.close()
    except Exception as e:
        err = e
    tmp = os.path.join(tempfile.gettempdir(), 'se_%d_%s.db' % (os.getpid(), os.path.basename(os.path.dirname(db_path))))
    try:  # 老式 Chrome 允许共享读：拷副本再读
        shutil.copy2(db_path, tmp)
        con = sqlite3.connect(tmp)
        try:
            return con.execute(
                'SELECT host_key, name, creation_utc, expires_utc FROM cookies').fetchall(), 'ok'
        finally:
            con.close()
    except Exception:
        return None, 'locked'          # 两种情况都失败 = 活动实例独占（CDP 兜底或等下轮）
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def us_to_ms(us):
    """Chromium 微秒(1601 纪元) → unix 毫秒；0/None → None（会话级）"""
    if not us:
        return None
    return int(us / 1000.0 - EPOCH_1601_TO_1970 * 1000)


def domain_ok(host, domains):
    """Cookie 域是否属于该平台自己的站点（同名 Cookie 会散落在别的站点上，必须按域过滤）"""
    h = (host or '').lower().lstrip('.')
    return any(h == d or h.endswith('.' + d) for d in domains)


def probe_platform(ent, plat, cfg, profiles_root):
    spec = cfg.get(plat) or {}
    listed = spec.get('cookies') or []
    if not listed:
        return {'status': 'ok', 'kind': 'none', 'reason': 'no-cookie-list'}
    # cookieGate:false ＝「这家登录态本就不落在 Cookie」（视频号在 localStorage）。磁盘探针无从作证
    # ⇒ 必须与 lib/detect-login.js 同口径（它认这个字段），否则会被判成「零凭证」假红。
    # 顺序放在「没配名单」之后：两个 reason 都要留一条能跑到的路（refresh 对二者同样处理）。
    if spec.get('cookieGate') is False:
        return {'status': 'ok', 'kind': 'none', 'reason': 'cookie-gate-off'}
    domains = [d.lower() for d in (spec.get('domains') or [])]
    db = os.path.join(profiles_root, ent, plat, 'Default', 'Network', 'Cookies')
    if not os.path.exists(db):
        return {'status': 'missing', 'kind': 'none'}
    rows, status = read_cookies(db)
    if status != 'ok':
        return {'status': status, 'kind': 'none'}
    hit = [r for r in rows if r[1] in listed and domain_ok(r[0], domains)]
    if not hit:
        return {'status': 'ok', 'kind': 'none', 'reason': 'none-of-listed'}
    out = {'status': 'ok', 'cookieCount': len(hit)}
    dated = [r for r in hit if r[3]]
    if not dated:
        out['kind'] = 'session'
        out['createdAt'] = max([us_to_ms(r[2]) for r in hit if us_to_ms(r[2])] or [None])
        return out
    # 同到期时间时按配置里的先后取（slave_sid 比 bizuin 更能说明"依据哪个 Cookie"）
    host, name, created_us, expires_us = min(dated, key=lambda r: (r[3], listed.index(r[1])))
    created, expires = us_to_ms(created_us), us_to_ms(expires_us)
    out.update({
        'kind': 'cookie',
        'cookie': name,
        'cookieDomain': host,
        'createdAt': created,
        'expiresAt': expires,
        'ttlDays': round((expires - created) / 86400000.0, 1) if created else None,
        'candidates': sorted(
            [{'name': r[1], 'domain': r[0], 'expiresAt': us_to_ms(r[3])} for r in hit],
            key=lambda c: c['expiresAt'] or 0),
    })
    return out


def fmt_ms(ms):
    if not ms:
        return 'session'
    dt = datetime.datetime.fromtimestamp(ms / 1000.0, datetime.timezone.utc) + datetime.timedelta(hours=8)
    return dt.strftime('%Y-%m-%d %H:%M')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--enterprise', required=True)
    ap.add_argument('--profiles-root', default=DEFAULT_PROFILES)
    ap.add_argument('--platforms', default='', help='逗号分隔，只探这些平台（默认全部）')
    ap.add_argument('--json', action='store_true', help='输出 JSON（默认也是 JSON，保留给调用方显式声明）')
    ap.add_argument('--verbose', action='store_true')
    a = ap.parse_args()
    try:  # GBK 控制台/被管道捕获时中文与 emoji 会崩，显式转 UTF-8
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

    cfg = load_cookie_cfg()
    plats = [p.strip() for p in a.platforms.split(',') if p.strip()] or list(cfg.keys())
    res = {p: probe_platform(a.enterprise, p, cfg, a.profiles_root) for p in plats}
    now = int(datetime.datetime.now().timestamp() * 1000)

    if a.verbose:
        print('企业=%s  读取时间=%s（北京时间）  profiles=%s' % (a.enterprise, fmt_ms(now), a.profiles_root))
        for p in plats:
            r = res[p]
            if r['kind'] == 'cookie':
                left = (r['expiresAt'] - now) / 86400000.0
                print('  %-12s %-8s %-26s %-30s TTL=%-7s 剩余 %.1f 天' % (
                    p, r['status'], r['cookie'], fmt_ms(r['expiresAt']), str(r.get('ttlDays')) + 'd', left))
            elif r['kind'] == 'session':
                print('  %-12s %-8s 会话级登录态（关实例即失效）' % (p, r['status']))
            else:
                print('  %-12s %-8s 无到期数据 %s' % (p, r['status'], r.get('reason', '')))
        return 0

    print(json.dumps({'enterprise': a.enterprise, 'probedAt': now, 'platforms': res},
                     ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
