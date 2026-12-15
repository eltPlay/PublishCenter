# -*- coding: utf-8 -*-
"""
apply_update_package.py —— 发布中心增量更新包应用脚本（目标机用）

用法:
  python scripts/apply_update_package.py                # 自动用 发布更新包/ 里最新的更新包
  python scripts/apply_update_package.py <更新包zip>     # 指定更新包
  加 --force 可在授权中心未关闭时强制更新(不推荐)
  加 --force-old 允许应用「比本仓版本旧」的更新包(默认拒绝,见下)

  新增(第二轮 P0):
  python scripts/apply_update_package.py <zip> --verify-only
      只做写盘前预检（9876/路径/集合/MANIFEST/hash/磁盘余量），不建备份、不写目标。
  python scripts/apply_update_package.py --rollback <backup-dir>
      按 backup-manifest.json 回滚一次应用；先核对每条备份文件自身 hash，再恢复/删除。
  python scripts/apply_update_package.py <zip> --workspace <工作空间根>
      测试/演练用；默认取本脚本所在工作空间根，正式更新不要乱传。

差异包（1208）:
  包内 package-kind.json 的 kind=delta 时，脚本会先读 delta-baseline.json（基线版本 + 未变动
  文件的 sha256 表），在**备份/写入之前**逐件核对本机现状；任何一件缺失或内容不符即整包拒绝，
  一个字节都不写（绝不允许半应用）。全量包（kind=incremental-update）行为不变。

防静默回滚（0922 加）:
  不传路径时按 mtime 自动挑包,没有版本概念——工作空间一旦夹带过一份陈年更新包
  (整体包里的 发布更新包/PublishCenter-update-*.zip 就是这种),一次"更新发布中心"
  就会把代码回滚到打包那天,且不报错。现在自动选包会拿包名里的版本
  (PublishCenter-update-<YYYY.MM.DD>-r<N>.zip)与本仓 publish-pipeline/VERSION.json 的
  version 比大小:包更旧就**拒绝应用**并打印两个版本号。确实要用旧包请显式传路径,
  或加 --force-old。每次都打印选中的包及其版本,不静默。

写盘前验收（第二轮 P0）:
  1) 9876 在线则拒绝(除非 --force)；自动选包时做文件名版本防回滚
  2) zip 可读；拒绝绝对路径/盘符/`..`/受保护前缀(大小写与反斜杠归一)
  3) 拒绝重复条目、非常规条目、符号链接；目录条目只允许安全目录
  4) MANIFEST.txt 恰一份且在包根、UTF-8 可解析；每条 payload 恰好一条清单记录，
     size/sha256 流式比对；清单不得列不存在条目，包内不得有未列 payload
  5) 清单版本行与包文件名版本（两边都可解析时）必须一致
  6) 粗估 staging+backup 磁盘余量

应用流程:
  1) 预检通过后，把 payload 解到系统 TEMP 的独立 staging，再逐条核对 size/sha256
  2) 对关键文件做语法/结构检查：
       node --check  index.js、auth-manager/server.js、lib/*.js
       JSON.parse    config.json、VERSION.json、package.json
       ast.parse     scripts/*.py
       node 不可用＝明确报错，不跳过
  3) 全部通过后才备份：被覆盖的现有文件 → publish-pipeline/_update-backup/<ts>/
     并写 backup-manifest.json（rel、sha256、existed、原大小）
  4) 逐文件 tmp+os.replace 覆盖；写完复验 hash → 路径自适应 → 再解析 config.json 等
  5) 任何写入/路径/后续 config 解析失败 → 自动按备份回滚（恢复原文件、删除本次新建文件）；
     回滚后复验失败退 2，并打印备份目录与人工恢复命令

可复用 API（供 restore_drill 等导入，不复制第二份哈希解析实现）:
  preflight_package(zpath, workspace=None, ...) -> plan dict
  extract_verified(zip_path, plan, dest_dir)
  rollback_from_backup(backup_dir, workspace) -> result dict
  UpdateError —— 可预期的失败，message 可直接展示

前提: 目标机已做过一次性整体部署(任意路径),依赖已按 AGENTS.md 恢复清单装好
"""
import os, sys, re, stat, json, socket, shutil, zipfile, hashlib
import tempfile, subprocess, datetime, glob, ast, io, tokenize, contextlib, time

# 1028：底座指纹与整体包同一口径。根级引导副本（V2 老机的包根 apply_update_package.py）旁边没有
# package_provenance.py，所以**允许导入失败**：失败时跳过底座比对并明确告警，不让老机因此卡死。
def _import_provenance():
    here = os.path.dirname(os.path.abspath(__file__))
    cands = [here,
             os.path.join(here, 'scripts'),
             os.path.join(here, 'publish-pipeline', 'scripts'),
             os.path.join(os.path.dirname(here), 'publish-pipeline', 'scripts')]
    for d in cands:
        if d and d not in sys.path:
            sys.path.insert(0, d)
    try:
        import package_provenance
        return package_provenance
    except Exception:
        return None

package_provenance = _import_provenance()

# 1012 修一个"假失败"：本脚本的成功提示里有 ✅/⚠/❌，而 Windows PowerShell 5.1 的控制台代码页是 936(GBK)，
# Python 按 GBK 编码 stdout ⇒ 崩在**最后一行 print**（文件已全部复制、备份已做），退码 1。
# sync_deploy_share.ps1 见非零就按 fail-safe 把 9876 留着停 ⇒ 每次 apply 都"成功但把服务整停"。
# 1012 客户机 apply r13 就是这样：日志里 CLIENT-VERSION 已=r13、9876=False。
# 兜底＝把 stdout/stderr 换成 UTF-8 且 errors=replace（宁可显示成 ? 也不许因为打印而失败）。
try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

MANIFEST_NAME = 'MANIFEST.txt'
# 1028: 两个包用途互斥（增量＝打补丁，整体＝新机迁移）。判据落在包内条目上，不靠文件名猜。
PACKAGE_KIND_NAME = 'package-kind.json'
# 1208: 差异包额外带一份「未变动文件的基线 sha256 表」。apply 在**任何写盘动作之前**
# 逐件核对本机现状；不一致＝基线不符，整包拒绝（绝不允许半应用）。
DELTA_BASELINE_NAME = 'delta-baseline.json'
DELTA_KIND = 'delta'
FULL_PACKAGE_MARKERS = ('打包清单.txt', 'package-provenance.json', 'package_provenance.json')
BACKUP_DIR_NAME = '_update-backup'

# 0920：'sites/official-site/config.json' 也列进来——它存示例企业A官网后台明文密码，整体包侧早就禁了，
# 更新包侧一旦有人误打进来，这里要**拒绝整个包**而不是盖掉目标机自己那份（目标机本地建这份配置）。
# 1023（第二轮 P0）：统一做大小写/反斜杠归一后比较；_update-backup/ 也列为受保护，回滚清单不能把备份删掉。
PROTECTED_PREFIXES = ('profiles/', 'auth-state/', 'input/', 'out/', 'node_modules/', BACKUP_DIR_NAME + '/')
PROTECTED_FILES = ('sites/official-site/config.json',)
PROTECTED = ('profiles/', 'auth-state/', 'input/', 'out/', 'node_modules/', 'sites/official-site/config.json',
             BACKUP_DIR_NAME + '/')  # 兼容旧引用

# 1028：config.json 有一部分是**这台机器自己的**（端口段/回收例外/GEO 实例/USB 刷新格），
# 更新包里的开发机值不能原样盖上去。只保留这些顶层键，其余键照常随包更新。
CONFIG_LOCAL_KEYS = ('portBand', 'recycleDisabledEnterprises', 'recycleDisabledPairs',
                     'externalInstances', 'usbBackup', 'usbFullRefresh')
# _wsroot_/ 条目只能指向工作空间里**非运行状态**的文本件；这些前缀/文件一律拒绝，
# 防止用前缀绕过上面的 PROFILES/AUTH_STATE 保护（例如 _wsroot_/publish-pipeline/profiles/x）。
WSROOT_DENY_PREFIXES = ('publish-pipeline/', '.git/', '_archive/', '临时文件/',
                        '知识库/', '企业配图/', '产物库/', '.workbuddy/memory/')
WSROOT_DENY_FILES = {'cookies.json', 'cookies_playwright.json', 'website_progress.json',
                     'company_config.json', 'geo-topics.json', 'enterprises.json', 'credentials.json',
                     'cred1.json', 'cred2.json'}

# 2026-10-20 公司机改名：D:/path/to/workspace -> D:/path/to/workspace。目标机（如示例企业D）仍可能用旧名，
# 所以这里保留两个「开发机路径」写法，adapt_paths 两路都改写。只认新名会让发往旧布局机器的
# 更新包静默留下 D:/path/to/workspace 绝对路径（apply 不报错，运行时才炸）。
DEV_WS_ALIASES = ('D:/path/to/workspace', 'D:/path/to/workspace')
DEV_HOME = 'C:/Users/user'

# 1208：两代版本号都要能解析（旧包仍在共享位/客户机）。
#   现行 `<YYYY.MM.DD>.<N>`；旧 `<YYYY.MM.DD>-r<N>`。比较见 ver_tuple()：现行恒大于旧。
RE_PKG_VER = re.compile(
    r'PublishCenter-update-((?:\d{4}\.\d{2}\.\d{2}-r\d+)|(?:\d{4}\.\d{2}\.\d{2}\.\d{4,}))\.zip$')
RE_VER_CURRENT = re.compile(r'^(\d{4})\.(\d{2})\.(\d{2})\.(\d{4,})$')
RE_VER_LEGACY = re.compile(r'^(\d{4})\.(\d{2})\.(\d{2})-r(\d+)$')
RE_VER = RE_VER_LEGACY   # 兼容旧引用（旧形态）
RE_DRIVE = re.compile(r'^[A-Za-z]:')
RE_MANIFEST_ENTRY = re.compile(r'^(?P<rel>.+?)  (?P<size>\d+) bytes  sha256=(?P<sha>[0-9a-fA-F]{64})$')
RE_DELETE_ENTRY = re.compile(r'^DELETE\s+(?P<rel>.+?)\s*$')
RE_SHA256 = re.compile(r'^[0-9a-fA-F]{64}$')
RE_WIN_RESERVED = re.compile(r'^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$', re.I)
WIN_ILLEGAL_CHARS = '<>:"|?*'


class UpdateError(Exception):
    """可预期的更新包/回滚错误：message 直接展示给操作者。"""


# ===== 路径 =====

def script_dir():
    return os.path.dirname(os.path.abspath(__file__))


def default_workspace():
    """从脚本位置反推工作空间根：scripts/ 与 publish-pipeline/ 两个落点都支持。"""
    here = script_dir()
    if os.path.basename(here) == 'scripts':
        pipeline = os.path.dirname(here)
    elif os.path.basename(here) == 'publish-pipeline':
        pipeline = here
    else:
        cand = os.path.join(here, 'publish-pipeline')
        pipeline = cand if os.path.isdir(cand) else os.path.dirname(here)
    return os.path.dirname(os.path.abspath(pipeline))


def resolve_workspace(workspace=None):
    """返回 (工作空间根, publish-pipeline 目录)；显式 --workspace 一律按工作空间根解释。"""
    ws = os.path.abspath(os.path.expanduser(workspace)) if workspace else default_workspace()
    if not os.path.isdir(ws):
        raise UpdateError('工作空间不存在或不是目录: %s' % ws)
    pipeline = os.path.join(ws, 'publish-pipeline')
    if not os.path.isdir(pipeline):
        raise UpdateError('工作空间里找不到 publish-pipeline 目录: %s' % pipeline)
    return ws, pipeline


def normalize_rel(name, allow_dir=False):
    """把 zip/清单里的相对路径归一为 forward-slash 并拒绝危险写法。

    目录条目只有 allow_dir=True 时接受（末尾 / 被去掉）。拒绝绝对路径、盘符、
    空段、`.`、`..`、NUL；反斜杠一律按 `/` 处理后再判定。
    """
    if not isinstance(name, str) or not name or '\x00' in name:
        raise UpdateError('非法路径条目: %r' % (name,))
    s = name.replace('\\', '/')
    is_dir = s.endswith('/')
    if is_dir:
        if not allow_dir:
            raise UpdateError('目录条目不能作为文件 payload: %r' % name)
        s = s[:-1]
    if not s:
        raise UpdateError('空路径条目')
    if s.startswith('/') or RE_DRIVE.match(s):
        raise UpdateError('拒绝绝对路径/盘符路径: %r' % name)
    parts = s.split('/')
    if any(p in ('', '.', '..') for p in parts):
        raise UpdateError('拒绝含空段/./.. 的路径: %r' % name)
    for p in parts:
        # Windows 上这些写法要么是 ADS/非法字符，要么会被系统静默去掉尾随空格/点，
        # 导致两个不同清单条目落到同一个文件（hash 对得上但内容互相覆盖）。
        if any(ord(ch) < 32 for ch in p) or any(ch in p for ch in WIN_ILLEGAL_CHARS) or p != p.rstrip(' .'):
            raise UpdateError('Windows 非法文件名（控制字符/含 <>:"|?* /以空格或点结尾）: %r' % name)
        if RE_WIN_RESERVED.match(p):
            raise UpdateError('Windows 保留设备名，拒绝: %r' % name)
    return '/'.join(parts)


def is_protected(rel):
    low = rel.replace('\\', '/').casefold()
    if low in PROTECTED_FILES:
        return True
    return any(low == p.rstrip('/') or low.startswith(p) for p in PROTECTED_PREFIXES)


# ===== workspace-root payload（1028）=====
# 既有 payload 语义是「相对 publish-pipeline/」。少数**工作空间根**文件（如 恢复环境.bat：它调用
# publish-pipeline\scripts\* 与 runtime\setup-env.ps1）也必须能随增量包更新。用固定前缀显式区分，
# 不做目录穿越、不改既有条目语义：
#     _wsroot_/恢复环境.bat  →  <工作空间根>/恢复环境.bat
# 前缀里的下划线是为了不可能与 publish-pipeline 下真实目录重名；空子路径与非前缀条目一律按原语义走。
WSROOT_PREFIX = '_wsroot_'


def payload_scope(rel):
    """返回 (kind, sub)：kind ∈ {'pipeline','workspace'}，sub 是相对该 base 的路径。"""
    r = normalize_rel(rel)
    if r == WSROOT_PREFIX:
        raise UpdateError('wsroot 前缀必须带文件名，不能单独作为条目: %r' % rel)
    if r.startswith(WSROOT_PREFIX + '/'):
        return 'workspace', normalize_rel(r[len(WSROOT_PREFIX) + 1:])
    return 'pipeline', r


def payload_target(rel, workspace, pipeline):
    """按 payload 语义算出真实目标；越界仍由 target_under 兜底拒绝。"""
    kind, sub = payload_scope(rel)
    base = workspace if kind == 'workspace' else pipeline
    return target_under(base, sub)


def is_protected_payload(rel):
    """按 payload 的真实落点判受保护，而不是只看包内字面路径。

    1028 起增量包会带 _wsroot_/ 目录；如果只对 '_wsroot_/publish-pipeline/profiles/x'
    跑旧的 is_protected()，它匹配不到 'profiles/'，等于给运行状态开了一条旁路。
    """
    kind, sub = payload_scope(rel)
    if kind == 'workspace':
        low = sub.replace('\\', '/').casefold()
        if any(low == p.rstrip('/') or low.startswith(p) for p in WSROOT_DENY_PREFIXES):
            return True
        if '/' not in low and low in {x.casefold() for x in WSROOT_DENY_FILES}:
            return True
        if '/' not in low and low.startswith('cookies') and low.endswith('.json'):
            return True
        return False
    return is_protected(sub)


def target_under(base, rel):
    """base/rel 必须落在 base 内；拒绝越界（防清单/zip 双保险）。"""
    base_abs = os.path.abspath(base)
    target = os.path.abspath(os.path.join(base_abs, rel.replace('/', os.sep)))
    try:
        common = os.path.commonpath([base_abs, target])
    except ValueError:
        raise UpdateError('路径跨盘/越界: %s' % rel)
    if os.path.normcase(common) != os.path.normcase(base_abs) or os.path.normcase(target) == os.path.normcase(base_abs):
        raise UpdateError('路径越界: %s' % rel)
    return target


def _pid_alive(pid):
    if not pid or pid <= 0:
        return False
    try:
        if os.name == 'nt':
            out = subprocess.run(['tasklist', '/FI', 'PID eq %d' % pid, '/NH'],
                                 capture_output=True, text=True, timeout=10)
            return str(pid) in (out.stdout or '')
        os.kill(pid, 0)
        return True
    except Exception:
        return False


@contextlib.contextmanager
def workspace_apply_lock(pipeline_root):
    """同一个工作空间同时只允许一个 apply/rollback 写盘（1029 E6）。

    两个更新进程并发时，一方回滚会把另一方刚写好的文件恢复成旧版，双方都报成功。
    锁文件放系统 TEMP（按工作空间路径哈希），不污染工作空间；同 pid 已死或超过 2 小时的锁视为残留。
    """
    ws = os.path.dirname(os.path.abspath(pipeline_root))
    key = hashlib.sha1(os.path.normcase(ws).encode('utf-8')).hexdigest()[:16]
    path = os.path.join(tempfile.gettempdir(), 'wb-apply-%s.lock' % key)
    for _attempt in range(2):
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            info = {}
            try:
                with open(path, encoding='utf-8') as f:
                    info = json.load(f)
            except Exception:
                pass
            pid = int(info.get('pid') or 0)
            age = time.time() - float(info.get('ts') or 0)
            if _pid_alive(pid) and pid != os.getpid() and age < 2 * 3600:
                raise UpdateError('另一个更新进程正在应用（pid=%d，锁 %s）；等它结束再试，'
                                  '确认是残留才手工删锁' % (pid, path))
            try:
                os.unlink(path)
            except OSError:
                pass
            continue
        try:
            os.write(fd, json.dumps({'pid': os.getpid(), 'ts': time.time()}).encode('utf-8'))
        finally:
            os.close(fd)
        break
    else:
        raise UpdateError('拿不到更新锁（%s）；请检查是否有残留锁' % path)
    try:
        yield
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


# ===== 基础工具 =====

def port9876_open():
    s = socket.socket()
    s.settimeout(1.5)
    r = s.connect_ex(('127.0.0.1', 9876))
    s.close()
    return r == 0


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    n = 0
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            n += len(chunk)
            h.update(chunk)
    return n, h.hexdigest()


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def hash_zip_member(z, info):
    """流式读取 zip 成员，返回 (字节数, sha256)；不整包载入内存。"""
    h = hashlib.sha256()
    n = 0
    try:
        with z.open(info) as f:
            for chunk in iter(lambda: f.read(1 << 20), b''):
                n += len(chunk)
                h.update(chunk)
    except (zipfile.BadZipFile, RuntimeError, OSError) as e:
        raise UpdateError('读取 zip 条目失败 %s: %s' % (info.filename, e))
    return n, h.hexdigest()


def version_of_package(path):
    m = RE_PKG_VER.search(os.path.basename(path))
    return m.group(1) if m else ''


pkg_version_of = version_of_package   # 兼容 0922 起的旧内部名


def _finish_declared_versions(out):
    """从 filename/manifest/kind 三个来源里挑出可解析版本，effective 取**最小值**。

    取最小值是刻意保守：只要任一声明说这是旧版，就按旧版过闸。
    """
    parsed = [(k, out.get(k) or '') for k in ('kind', 'manifest', 'filename') if ver_tuple(out.get(k) or '')]
    out['parsedSources'] = [k for k, _v in parsed]
    out['effective'] = min((v for _k, v in parsed), key=ver_tuple) if parsed else ''
    out['unknown'] = not parsed
    return out


def _versions_from_open_zip(z, filename_version=''):
    """读已打开的 zip 里的版本锚点（不写盘、不校验 hash；校验在 preflight 后面做）。"""
    out = {'filename': filename_version, 'manifest': '', 'kind': ''}
    try:
        out['kind'] = str(read_package_kind(z).get('packageVersion') or '').strip()
    except Exception:
        pass
    try:
        info = z.getinfo('MANIFEST.txt')
        parsed = parse_manifest_text(z.read(info).decode('utf-8-sig'))
        out['manifest'] = str(parsed['meta'].get('version') or '').strip()
    except (KeyError, UpdateError, UnicodeDecodeError, OSError, zipfile.BadZipFile):
        pass
    return _finish_declared_versions(out)


def declared_versions(path):
    """包版本三来源（P0 1029）：`package-kind.json` → `MANIFEST.txt` → 文件名。

    返回 {'filename','manifest','kind','effective','parsedSources','unknown'}。
    为什么要有：全链路此前只从文件名取版本，`PublishCenter-update-<ver> (1).zip`
    （浏览器重名下载/资源管理器副本/U 盘改名）会让版本闸整体跳过，把已部署机器真降级。
    """
    filename_version = version_of_package(path)
    try:
        with zipfile.ZipFile(path) as z:
            return _versions_from_open_zip(z, filename_version)
    except (zipfile.BadZipFile, OSError):
        return _finish_declared_versions({'filename': filename_version, 'manifest': '', 'kind': ''})


def ver_tuple(v):
    """可比较版本 key（5 元组）：现行 `(1,0,0,0,N)`；旧 `(0,Y,M,D,N)`。

    第 0 位是「代」⇒ 所有新号恒大于所有旧号；新号内部只比全局序号 N；旧号内部比 (日期, rN)。
    与 gen_release.ver_tuple 同一契约（本文件是随包自举件，不能 import 仓内模块）。
    """
    if not isinstance(v, str):
        return None
    s = v.strip()
    m = RE_VER_CURRENT.match(s)
    if m:
        return (1, 0, 0, 0, int(m.group(4)))
    m = RE_VER_LEGACY.match(s)
    if m:
        return (0, int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4)))
    return None


def repo_version(pipeline_root=None):
    if pipeline_root is None:
        pipeline_root = os.path.join(default_workspace(), 'publish-pipeline')
    try:
        with open(os.path.join(pipeline_root, 'VERSION.json'), encoding='utf-8-sig') as f:
            return json.load(f).get('version', '')
    except Exception:
        return ''


def latest_package(workspace=None):
    ws = os.path.abspath(os.path.expanduser(workspace)) if workspace else default_workspace()
    cands = glob.glob(os.path.join(ws, '发布更新包', 'PublishCenter-update-*.zip'))
    if not cands:
        return None

    def key(p):
        # 1028：按**版本号**选，不按 mtime——把旧包后拷进目录（或同步工具保留原 mtime）
        # 会让 mtime 最大的反而是旧包，自动更新就会静默降级。
        # 1029：版本从包内锚点（package-kind → MANIFEST → 文件名）读，改名副本也能正确参与比较；
        # 读不出版本的包排在最后，绝不因为文件名缺失版本而被优先选中。
        v = ver_tuple(declared_versions(p)['effective'])
        return (v or (0, 0, 0, 0, 0), os.path.getmtime(p))

    return max(cands, key=key)


# ===== MANIFEST 解析（唯一实现；make_update_package.py 也 import 本函数做打包自证） =====

RE_META_LINES = (
    re.compile(r'^版本[:：]\s*(.*?)\s*$'),
    re.compile(r'^打包时间[:：]\s*(.*?)\s*$'),
    re.compile(r'^变更[:：]\s*(.*)$'),
    re.compile(r'^文件数[:：]\s*(\d+)\s*$'),
    re.compile(r'^目标机更新[:：]'),
    re.compile(r'^基线漂移放行[:：]\s*(.*)$'),
)
# 1207：未知元数据行（`标签: 值`）只告警不拒绝，否则每加一条元数据（如 r38 的「基线漂移放行」）
# 都会把还没升级的机器挡在门外——旧机只能靠包里新脚本自举，等于把升级链掐断。
# 判据刻意收窄成「无路径分隔符的短标签＋冒号」：坏掉的 payload 行（`x.js  12 bytes  sha256=...`）
# 没有冒号、仍按原严格逻辑拒绝，不会因为放宽元数据而漏校验文件。
RE_UNKNOWN_META_LINE = re.compile(r'^[^/\\:：\s][^/\\:：]{0,23}[:：]\s*.*$')


def _is_separator(line):
    return bool(re.match(r'^-{3,}\s*$', line))


def _looks_metadata_or_separator(line):
    return _is_separator(line) or any(r.match(line) for r in RE_META_LINES)


def parse_manifest_text(text, allow_unknown_meta=True):
    """解析 MANIFEST.txt 文本 → {'meta','entries','deletes','warnings'}。

    严格：重复条目/非法路径/清单自列 MANIFEST.txt 都直接抛 UpdateError，
    不静默忽略（否则漏一条就等于少校验一个文件）。`DELETE <rel>` 表示目标机应删除该文件
    （1029 E4：增量包此前只能加/改，删不掉旧模块）。

    allow_unknown_meta=True（现行）：不认识的 `标签: 值` 元数据行收进 warnings 放行，
    只打印不拒绝；allow_unknown_meta=False 保留旧行为（直接 UpdateError），供测试取证，
    并让「未知行＝整包拒绝」这条旧口径仍可被断言到。
    """
    if text.startswith('\ufeff'):
        text = text[1:]
    meta = {'title': '', 'version': '', 'packed_at': '', 'changes': '', 'file_count': None,
            'baseline_waiver': ''}
    entries = []
    deletes = []
    warnings = []
    seen = {}
    title_set = False
    for raw in text.splitlines():
        line = raw.rstrip('\r')
        if not line.strip():
            continue
        if not title_set:
            if _looks_metadata_or_separator(line) or RE_MANIFEST_ENTRY.match(line):
                raise UpdateError('MANIFEST 首行不是标题（文件可能损坏）: %r' % line[:80])
            meta['title'] = line.strip()
            title_set = True
            continue
        if _is_separator(line):
            continue
        m = RE_META_LINES[0].match(line)
        if m:
            if meta['version']:
                raise UpdateError('MANIFEST 版本行重复')
            meta['version'] = m.group(1).strip()
            continue
        m = RE_META_LINES[1].match(line)
        if m:
            meta['packed_at'] = m.group(1).strip()
            continue
        m = RE_META_LINES[2].match(line)
        if m:
            meta['changes'] = m.group(1).strip()
            continue
        m = RE_META_LINES[3].match(line)
        if m:
            if meta['file_count'] is not None:
                raise UpdateError('MANIFEST 文件数行重复')
            meta['file_count'] = int(m.group(1))
            continue
        if RE_META_LINES[4].match(line):
            continue
        m = RE_META_LINES[5].match(line)
        if m:
            meta['baseline_waiver'] = m.group(1).strip()
            continue
        dm = RE_DELETE_ENTRY.match(line)
        if dm:
            rel = normalize_rel(dm.group('rel').strip())
            if rel.casefold() == MANIFEST_NAME.casefold():
                raise UpdateError('MANIFEST 不得删除自身')
            key = rel.casefold()
            if key in seen:
                raise UpdateError('MANIFEST 重复条目（payload 与 DELETE 不得同路径）: %s' % rel)
            seen[key] = True
            deletes.append(rel)
            continue
        m = RE_MANIFEST_ENTRY.match(line)
        if not m:
            if allow_unknown_meta and RE_UNKNOWN_META_LINE.match(line):
                warnings.append('MANIFEST 含未知元数据行（已忽略，不影响文件校验；'
                                '旧版 apply 会因此拒绝整包）: %r' % line[:120])
                continue
            raise UpdateError('MANIFEST 有无法解析的行: %r' % line[:120])
        rel = normalize_rel(m.group('rel'))
        if rel.casefold() == MANIFEST_NAME.casefold():
            raise UpdateError('MANIFEST 不得把自己列为 payload')
        key = rel.casefold()
        if key in seen:
            raise UpdateError('MANIFEST 重复条目: %s' % rel)
        seen[key] = True
        entries.append({'rel': rel, 'size': int(m.group('size')), 'sha256': m.group('sha').lower()})
    if not title_set:
        raise UpdateError('MANIFEST 为空')
    return {'meta': meta, 'entries': entries, 'deletes': deletes, 'warnings': warnings}


def detect_package_kind(z):
    """'incremental' / 'full' / 'unknown'——只看包内条目，不解压、不读配置。"""
    names = {normalize_rel(i.filename) for i in z.infolist() if not i.is_dir()}
    if PACKAGE_KIND_NAME in names:
        return 'incremental'
    if any(m in names for m in FULL_PACKAGE_MARKERS):
        return 'full'
    return 'unknown'


def read_package_kind(z):
    """读 package-kind.json（schema 2 起含版本/gitHead/底座指纹）。缺失返回 {}。"""
    infos = [i for i in z.infolist()
             if not i.is_dir() and normalize_rel(i.filename) == PACKAGE_KIND_NAME]
    if not infos:
        return {}
    if len(infos) > 1:
        raise UpdateError('package-kind.json 不是恰好一份（%d）' % len(infos))
    if infos[0].file_size > 256 * 1024:
        raise UpdateError('package-kind.json 异常过大（%d 字节）' % infos[0].file_size)
    try:
        obj = json.loads(z.read(infos[0]).decode('utf-8-sig'))
    except (ValueError, UnicodeDecodeError) as e:
        raise UpdateError('package-kind.json 不是有效 JSON: %s' % e)
    if not isinstance(obj, dict):
        raise UpdateError('package-kind.json 顶层必须是对象')
    return obj


def read_delta_baseline(z):
    """读差异包里的 delta-baseline.json；不存在返回 None，格式坏直接抛 UpdateError。"""
    infos = [i for i in z.infolist()
             if not i.is_dir() and normalize_rel(i.filename) == DELTA_BASELINE_NAME]
    if not infos:
        return None
    if len(infos) > 1:
        raise UpdateError('delta-baseline.json 不是恰好一份（%d）' % len(infos))
    if infos[0].file_size > 16 * 1024 * 1024:
        raise UpdateError('delta-baseline.json 异常过大（%d 字节）' % infos[0].file_size)
    try:
        obj = json.loads(z.read(infos[0]).decode('utf-8-sig'))
    except (ValueError, UnicodeDecodeError) as e:
        raise UpdateError('delta-baseline.json 不是有效 JSON: %s' % e)
    if not isinstance(obj, dict):
        raise UpdateError('delta-baseline.json 顶层必须是对象')
    files = obj.get('files')
    if not isinstance(files, dict) or not files:
        raise UpdateError('delta-baseline.json 缺少 files 基线表（差异包无法核对基线，拒绝应用）')
    clean = {}
    for rel, sha in files.items():
        r = normalize_rel(str(rel))
        s = str(sha).strip().lower()
        if not RE_SHA256.match(s):
            raise UpdateError('delta-baseline.json 的 sha256 非法：%s' % r)
        if is_protected_payload(r):
            raise UpdateError('基线表不得指向受保护路径：%s' % r)
        clean[r] = s
    obj['files'] = clean
    return obj


def check_delta_baseline(baseline, workspace, pipeline_root):
    """核对本机现状是否仍是差异包声明的那份基线；返回不符项列表（空＝通过）。

    只做读操作（存在性 + sha256），不建备份、不写盘——因此可以在预检和正式写盘前各跑一次。
    """
    bad = []
    for rel in sorted(baseline['files']):
        expected = baseline['files'][rel]
        try:
            target = payload_target(rel, workspace, pipeline_root)
            if not os.path.isfile(target):
                bad.append((rel, 'missing'))
                continue
            _n, digest = sha256_file(target)
            if digest.lower() != expected:
                bad.append((rel, 'modified'))
        except UpdateError:
            raise
        except OSError as e:
            bad.append((rel, 'unreadable:%s' % e))
    return bad


def read_manifest_from_zip(z, info):
    try:
        data = z.read(info)
    except (zipfile.BadZipFile, RuntimeError, OSError) as e:
        raise UpdateError('读取 MANIFEST.txt 失败: %s' % e)
    if len(data) > 5 * 1024 * 1024:
        raise UpdateError('MANIFEST.txt 异常过大（%d 字节），拒绝' % len(data))
    try:
        text = data.decode('utf-8-sig')
    except UnicodeDecodeError as e:
        raise UpdateError('MANIFEST.txt 不是 UTF-8 文本: %s' % e)
    return parse_manifest_text(text)


# ===== zip 扫描 =====

def scan_zip(z):
    """返回 (payload=[(ZipInfo, rel)], dirs=[rel], manifests=[ZipInfo])。

    在触碰磁盘之前完成：路径归一、受保护前缀、重复/冲突、符号链接/非常规条目检查。
    """
    payload = []
    dirs = []
    manifests = []
    kinds = {}
    for info in z.infolist():
        raw = info.filename
        if not raw:
            raise UpdateError('zip 含空文件名条目')
        if getattr(info, 'flag_bits', 0) & 0x1:
            raise UpdateError('zip 条目已加密，无法校验: %s' % raw)
        # MANIFEST 按 basename 认：恰好一份且在根；嵌套的第二份会在 preflight 报“多份”。
        base = raw.replace('\\', '/').rstrip('/').rsplit('/', 1)[-1]
        if base == MANIFEST_NAME:
            manifests.append(info)
            continue
        is_dir = info.is_dir() or raw.endswith('/')
        if is_dir:
            rel = normalize_rel(raw, allow_dir=True)
            if is_protected_payload(rel):
                raise UpdateError('包内含受保护目录条目，拒绝整个包: %s' % rel)
            key = rel.casefold()
            if key in kinds:
                raise UpdateError('zip 内重复/冲突条目: %s' % rel)
            kinds[key] = 'dir'
            dirs.append(rel)
            continue
        rel = normalize_rel(raw)
        if is_protected_payload(rel):
            raise UpdateError('包内含受保护路径，拒绝整个包: %s' % rel)
        mode = (info.external_attr >> 16) & 0xFFFF
        if mode:
            fmt = stat.S_IFMT(mode)
            if stat.S_ISLNK(mode):
                raise UpdateError('包内含符号链接条目，拒绝: %s' % rel)
            if fmt not in (0, stat.S_IFREG):
                raise UpdateError('包内含非常规 zip 条目（mode=%o），拒绝: %s' % (fmt, rel))
        key = rel.casefold()
        if key in kinds:
            raise UpdateError('zip 内重复条目（大小写归一后同名）: %s' % rel)
        kinds[key] = 'file'
        payload.append((info, rel))
    return payload, dirs, manifests


# ===== 预检 =====

def preflight_package(zpath, workspace=None, force=False, force_old=False,
                      explicit=True, check_service=True, origin=None, strict_base=False,
                      force_unknown=False):
    """写盘前预检，返回 plan dict；任何不通过都抛 UpdateError。

    参数:
      zpath        更新包 zip 路径
      workspace    工作空间根；None=按脚本位置反推真实工作空间
      force        True=跳过 9876 在线检查（--force 语义）
      force_old    允许应用「比本仓旧」的更新包（默认连显式路径也拒绝）
      explicit     True=调用方显式指定包（仅用于打印来源；版本闸对显式包同样生效）
      check_service 是否做 9876 检查（restore_drill 做纯包校验时可传 False）
      origin       打印用的来源说明（命令行指定 / 自动挑选）
      strict_base  True=包内底座指纹与本机不一致就拒绝（新机/换底座时用）
      force_unknown 包内与文件名都读不出版本时仍放行（默认拒绝，防静默降级）
    """
    zpath = os.path.abspath(os.path.expanduser(zpath))
    ws, pipeline = resolve_workspace(workspace)
    if not os.path.isfile(zpath):
        raise UpdateError('找不到更新包: %s' % zpath)
    if check_service and not force and port9876_open():
        raise UpdateError('授权中心正在运行(9876)。请先关闭它(任务栏或进程里的 node auth-manager)，'
                          '更新后再双击 start-auth-manager.bat 重启。强制更新请加 --force')

    pkg_ver = version_of_package(zpath)
    repo_ver = repo_version(pipeline)
    warnings = []
    # 版本闸在读完包内锚点后再判（见下方 declared）；只看文件名会被改名副本绕过。

    try:
        z = zipfile.ZipFile(zpath)
    except (zipfile.BadZipFile, OSError) as e:
        raise UpdateError('更新包无法打开/不是有效 zip: %s (%s)' % (zpath, e))

    kind_meta = {}
    base_meta = None
    cur_base = None
    base_mismatch = None
    delta_baseline = None
    delta_files = 0
    with z:
        kind = detect_package_kind(z)
        if kind == 'full':
            raise UpdateError('这是整体迁移包（包根有 打包清单.txt / package_provenance.json），不能当增量更新包应用。'
                              '整体包用法＝解压到新机/整机迁移，走包内 解压整体包.bat（受保护路径会保留目标机已有企业/配置）；'
                              '只更新已部署机器的代码请用 PublishCenter-update-<版本>.zip。')
        payload, dirs, manifests = scan_zip(z)
        if len(manifests) != 1:
            raise UpdateError('更新包必须恰好包含一份根级 MANIFEST.txt（实际 %d 份）' % len(manifests))
        minfo = manifests[0]
        if minfo.is_dir() or normalize_rel(minfo.filename) != MANIFEST_NAME:
            raise UpdateError('MANIFEST.txt 必须位于更新包根目录')
        parsed = read_manifest_from_zip(z, minfo)
        meta = parsed['meta']
        entries = parsed['entries']
        deletes = parsed.get('deletes') or []
        warnings.extend(parsed.get('warnings') or [])
        manifest_ver = meta.get('version', '')
        # 1029 E4：DELETE 条目与 payload 同路径已由 parser 拒绝；这里再按落点判受保护，
        # 防止用 DELETE 删知识库/配置/登录态。
        payload_keys = {e['rel'].casefold() for e in entries}
        for rel in deletes:
            if is_protected_payload(rel):
                raise UpdateError('拒绝删除受保护路径: %s' % rel)
            if rel.casefold() in payload_keys:
                raise UpdateError('DELETE 与 payload 同路径: %s' % rel)

        if pkg_ver and manifest_ver:
            a, b = ver_tuple(pkg_ver), ver_tuple(manifest_ver)
            if a and b and a != b:
                raise UpdateError('MANIFEST 版本行与包文件名版本不一致: 清单 %s / 文件名 %s'
                                  % (manifest_ver, pkg_ver))
            if not a or not b:
                warnings.append('清单版本或包文件名版本有一边无法解析，跳过两者一致性比较')

        # 1028：package-kind.json 是增量包的机器可读锚点；版本三方（文件名/清单/锚点）必须一致。
        kind_meta = read_package_kind(z)
        meta_ver = str(kind_meta.get('packageVersion') or '').strip()
        if meta_ver:
            a, b = ver_tuple(meta_ver), ver_tuple(manifest_ver or pkg_ver)
            if a and b and a != b:
                raise UpdateError('package-kind.json 版本 %s 与清单/文件名版本 %s 不一致'
                                  % (meta_ver, manifest_ver or pkg_ver))
            if b and not a:
                warnings.append('package-kind.json 的版本号无法解析，跳过锚点版本比较')

        # 1029 P0：版本闸改为「三来源取最小」，不再只看文件名。
        declared = _finish_declared_versions({'filename': pkg_ver, 'manifest': manifest_ver,
                                              'kind': meta_ver})
        eff = declared['effective']
        a, b = ver_tuple(eff), ver_tuple(repo_ver)
        if not a:
            msg = ('包版本读不出来（文件名=%r / MANIFEST=%r / package-kind=%r），'
                   '无法确认它不是旧包' % (pkg_ver, manifest_ver, meta_ver))
            if not force_unknown:
                raise UpdateError(msg + '；默认拒绝以防静默降级。确认要装请加 --force-unknown')
            warnings.append(msg + '，已按 --force-unknown 放行（风险自负）')
        elif b and a < b and not force_old:
            raise UpdateError('更新包比本仓版本旧，已拒绝应用（防静默降级）: 包版本 %s < 本仓 %s；'
                              '如确实要用旧包，请加 --force-old' % (eff, repo_ver))
        elif b and a > b:
            warnings.append('这是升级包：包版本 %s > 本仓 %s' % (eff, repo_ver))
        if not b:
            warnings.append('本仓 VERSION.json 读不到/格式异常，无法做版本闸（%r）' % (repo_ver,))
        base_meta = str(kind_meta.get('basePayloadFingerprint') or '').strip() or None
        if base_meta and package_provenance is not None:
            try:
                cur_base, _n = package_provenance.anchor(ws)
            except Exception as e:
                warnings.append('本机底座指纹算不出（%s），跳过底座比对' % str(e)[:80])
            else:
                base_mismatch = (base_meta != cur_base)
                if base_mismatch:
                    msg = ('底座指纹不一致：包 %s… / 本机 %s…。本增量包只带代码与文本层，'
                           'runtime/chrome/node_modules 不随它走；如本机不是从同一整体包起家，'
                           '先取匹配的整体包，别把代码补丁当地基。'
                           % (base_meta[:10], str(cur_base)[:10]))
                    if strict_base:
                        raise UpdateError(msg)
                    warnings.append(msg)
        elif base_meta and package_provenance is None:
            warnings.append('包内带底座指纹，但本机缺少 package_provenance.py，跳过比对')

        # 每条清单记录必须恰好对应一条 payload；size 与流式 sha256 都要对。
        payload_by_rel = {rel: (info, rel) for info, rel in payload}
        used = set()
        total_bytes = 0
        for ent in entries:
            rel = ent['rel']
            item = payload_by_rel.get(rel)
            if item is None:
                raise UpdateError('MANIFEST 列出的条目在包内不存在: %s' % rel)
            info = item[0]
            if info.file_size != ent['size']:
                raise UpdateError('条目大小与清单不符: %s（zip %d / 清单 %d）'
                                  % (rel, info.file_size, ent['size']))
            n, digest = hash_zip_member(z, info)
            if n != ent['size']:
                raise UpdateError('条目实际字节数与清单不符: %s（实际 %d / 清单 %d）'
                                  % (rel, n, ent['size']))
            if digest != ent['sha256']:
                raise UpdateError('条目 sha256 与清单不符: %s（已拒绝，未写任何目标文件）' % rel)
            used.add(rel)
            total_bytes += ent['size']
        unlisted = [rel for _, rel in payload if rel not in used]
        if unlisted:
            raise UpdateError('包内存在 MANIFEST 未列出的 payload（未列＝未校验，拒绝整个包）: %s'
                              % ', '.join(unlisted[:8]))

        fc = meta.get('file_count')
        if fc is not None and fc != len(entries):
            raise UpdateError('MANIFEST 文件数 %d 与实际条目数 %d 不一致' % (fc, len(entries)))

        # 1208 差异包：必须在任何写盘动作之前证明本机还是包声明的基线。
        # 「基线不符就拒绝」是硬约束——差异包只带变动件，基线不对时继续写＝把机器停在半新半旧。
        if str(kind_meta.get('kind') or '').strip().lower() == DELTA_KIND:
            delta_baseline = read_delta_baseline(z)
            if delta_baseline is None:
                raise UpdateError('这是差异包（package-kind.json 的 kind=delta），但包内缺 %s；'
                                  '包不完整，拒绝应用' % DELTA_BASELINE_NAME)
            base_ver = str(delta_baseline.get('packageVersion') or '').strip()
            if not base_ver:
                raise UpdateError('差异包基线表没有 packageVersion，无法判断基线，拒绝应用')
            if delta_baseline.get('targetVersion') and \
                    ver_tuple(str(delta_baseline['targetVersion'])) != ver_tuple(meta_ver or manifest_ver or pkg_ver):
                raise UpdateError('差异包基线表的目标版本 %s 与包版本 %s 不一致，拒绝应用'
                                  % (delta_baseline['targetVersion'], meta_ver or manifest_ver or pkg_ver))
            meta_delta = kind_meta.get('deltaBaseline') or {}
            if str(meta_delta.get('version') or '') != base_ver:
                raise UpdateError('package-kind.json 的基线版本 %r 与 %s 的 %r 不一致，拒绝应用'
                                  % (meta_delta.get('version'), DELTA_BASELINE_NAME, base_ver))
            delta_files = len(delta_baseline['files'])
            if meta_delta.get('fileCount') is not None and int(meta_delta['fileCount']) != delta_files:
                raise UpdateError('package-kind.json 基线件数 %r 与 %s 的 %d 不一致，拒绝应用'
                                  % (meta_delta.get('fileCount'), DELTA_BASELINE_NAME, delta_files))
            bad = check_delta_baseline(delta_baseline, ws, pipeline)
            if bad:
                shown = '；'.join('%s（%s）' % (r, how) for r, how in bad[:8])
                raise UpdateError('差异包基线不匹配，拒绝应用（未写任何文件）：%d 件与本包基线不符：%s%s。'
                                  '请改用全量更新包，或先把这台机恢复到 %s 再装。'
                                  % (len(bad), shown, ' …' if len(bad) > 8 else '', base_ver))

    # 磁盘余量：staging（TEMP 盘）放整包解压量；backup（工作空间盘）放现有文件副本，
    # 原子覆盖期间新旧文件会短暂并存，所以再按整包量粗算一次。
    margin = 8 * 1024 * 1024
    try:
        tmp_free = shutil.disk_usage(tempfile.gettempdir()).free
    except OSError as e:
        raise UpdateError('无法读取临时目录磁盘余量: %s' % e)
    if tmp_free < total_bytes + margin:
        raise UpdateError('系统 TEMP 磁盘余量不足（staging 需要约 %d 字节，可用 %d）'
                          % (total_bytes + margin, tmp_free))
    existing = 0
    for ent in entries:
        try:
            tp = payload_target(ent['rel'], ws, pipeline)
            if os.path.isfile(tp):
                existing += os.path.getsize(tp)
        except OSError:
            pass
    try:
        ws_free = shutil.disk_usage(pipeline).free
    except OSError as e:
        raise UpdateError('无法读取工作空间磁盘余量: %s' % e)
    if ws_free < existing + total_bytes + margin:
        raise UpdateError('工作空间磁盘余量不足（备份+覆盖约需 %d 字节，可用 %d）'
                          % (existing + total_bytes + margin, ws_free))

    plan = {
        'zip_path': zpath,
        'workspace': ws,
        'pipeline_root': pipeline,
        'version': manifest_ver or meta_ver or pkg_ver,
        'manifest_version': manifest_ver,
        'package_version': pkg_ver,
        'packed_at': meta.get('packed_at', ''),
        'declared_versions': declared,
        'effective_version': declared['effective'],
        'kind_meta': kind_meta,
        'delta_baseline': delta_baseline,
        'delta_baseline_files': delta_files,
        'base_fingerprint': base_meta,
        'current_base_fingerprint': cur_base,
        'base_mismatch': base_mismatch,
        'entries': [dict(e) for e in entries],
        'deletes': list(deletes),
        'total_bytes': total_bytes,
        'source': zpath,
        'origin': origin or ('命令行指定' if explicit else '自动挑选(最高版本)'),
        'file_count': len(entries),
        'warnings': warnings,
    }
    return plan


# ===== staging 解压 =====

def extract_verified(zip_path, plan, dest_dir):
    """按 plan 逐条流式解压到 dest_dir，边写边核对 size/sha256；失败抛 UpdateError。

    返回 {'extracted': n, 'bytes': n}。调用方负责清理 dest_dir（staging）。
    """
    zip_path = os.path.abspath(zip_path)
    dest = os.path.abspath(dest_dir)
    os.makedirs(dest, exist_ok=True)
    entries = plan.get('entries') or []
    plan_rels = [e['rel'] for e in entries]
    if len(plan_rels) != len(set(plan_rels)):
        raise UpdateError('plan 内存在重复条目，拒绝解压')
    try:
        z = zipfile.ZipFile(zip_path)
    except (zipfile.BadZipFile, OSError) as e:
        raise UpdateError('更新包无法打开/不是有效 zip: %s' % e)
    written = 0
    total = 0
    with z:
        payload, _dirs, _manifests = scan_zip(z)
        by_rel = {rel: info for info, rel in payload}
        if set(by_rel) != set(plan_rels):
            raise UpdateError('plan 与 zip payload 集合不一致，拒绝解压')
        for ent in entries:
            rel = ent['rel']
            info = by_rel[rel]
            if info.file_size != ent['size']:
                raise UpdateError('staging 前大小复核失败: %s' % rel)
            target = target_under(dest, rel)
            parent = os.path.dirname(target)
            os.makedirs(parent, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=parent, prefix='.' + os.path.basename(target) + '.', suffix='.part')
            h = hashlib.sha256()
            n = 0
            try:
                with os.fdopen(fd, 'wb') as out, z.open(info) as src:
                    for chunk in iter(lambda: src.read(1 << 20), b''):
                        n += len(chunk)
                        h.update(chunk)
                        out.write(chunk)
                if n != ent['size'] or h.hexdigest() != ent['sha256']:
                    raise UpdateError('staging 复核失败（size/sha256 不符）: %s' % rel)
                os.replace(tmp, target)
            except Exception:
                try:
                    os.remove(tmp)
                except OSError:
                    pass
                raise
            written += 1
            total += n
    return {'extracted': written, 'bytes': total}


# ===== 语法/结构检查（在备份之前） =====

def find_node(workspace=None):
    """找 node；找不到返回 None（调用方必须明确报错，不得跳过语法检查）。"""
    cands = []
    env_node = os.environ.get('NODE_EXE') or os.environ.get('NODE')
    if env_node:
        cands.append(env_node)
    which = shutil.which('node')
    if which:
        cands.append(which)
    roots = []
    if workspace:
        roots.append(workspace)
    # 脚本所在工作空间（scripts/ 与 publish-pipeline/ 两个落点都要能反推到工作空间根）
    roots.append(os.path.dirname(script_dir()))
    roots.append(os.path.dirname(os.path.dirname(script_dir())))
    roots.append(script_dir())
    for root in roots:
        cands.append(os.path.join(root, 'runtime', 'node', 'node.exe'))
        cands.append(os.path.join(root, 'node.exe'))
    # 便携运行时：sys.executable = <ws>/runtime/python/python.exe ⇒ 同级 <ws>/runtime/node/node.exe
    runtime_root = os.path.dirname(os.path.dirname(sys.executable))
    cands.append(os.path.join(runtime_root, 'node', 'node.exe'))
    for c in cands:
        try:
            if c and os.path.isfile(c):
                return os.path.abspath(c)
        except OSError:
            pass
    return None


def check_payload_syntax(staging, workspace=None):
    """对 staging 中关键文件做语法/结构检查；失败抛 UpdateError（尚未备份/写盘）。

    检查面（只看包里实际存在的文件）:
      node --check  index.js、auth-manager/server.js、lib/*.js
      JSON.parse    config.json、VERSION.json、package.json
      ast.parse     scripts/*.py
    node 不可用＝明确报错，不跳过。
    """
    js_files = []
    for rel in ('index.js', 'auth-manager/server.js'):
        p = os.path.join(staging, rel.replace('/', os.sep))
        if os.path.isfile(p):
            js_files.append((rel, p))
    libdir = os.path.join(staging, 'lib')
    if os.path.isdir(libdir):
        for name in sorted(os.listdir(libdir)):
            p = os.path.join(libdir, name)
            if name.lower().endswith('.js') and os.path.isfile(p):
                js_files.append(('lib/' + name, p))
    # 1029 E10：随包下发的 _wsroot_/** 里也有 JS（runtime/selfcheck.js 等）；坏一版会让客户机
    # 所有门禁失灵，必须和 pipeline 代码一样过 node --check。
    wsroot_staging = os.path.join(staging, WSROOT_PREFIX)
    if os.path.isdir(wsroot_staging):
        for root, _dirs, files in os.walk(wsroot_staging):
            for name in files:
                if not name.lower().endswith('.js'):
                    continue
                p = os.path.join(root, name)
                rel = os.path.relpath(p, staging).replace(os.sep, '/')
                js_files.append((rel, p))
    seen = set()
    js_files = [x for x in js_files if not (x[1] in seen or seen.add(x[1]))]

    if js_files:
        node = find_node(workspace)
        if not node:
            raise UpdateError('node 不可用：更新包含 %d 个 JS 文件，无法执行 node --check。'
                              '拒绝跳过语法检查；请先恢复 node（系统 PATH 或 runtime/node/）后重试。'
                              % len(js_files))
        for rel, path in js_files:
            try:
                p = subprocess.run([node, '--check', path], stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, timeout=120)
            except subprocess.TimeoutExpired:
                raise UpdateError('node --check 超时: %s' % rel)
            except OSError as e:
                raise UpdateError('无法执行 node --check（%s）: %s' % (node, e))
            if p.returncode != 0:
                detail = (p.stderr or p.stdout or b'').decode('utf-8', 'replace').strip()
                raise UpdateError('JS 语法检查失败（备份前已拦截）: %s\n%s' % (rel, detail[:1200]))

    for rel in ('config.json', 'VERSION.json', 'package.json'):
        p = os.path.join(staging, rel)
        if not os.path.isfile(p):
            continue
        try:
            with open(p, encoding='utf-8-sig') as f:
                json.load(f)
        except Exception as e:
            raise UpdateError('JSON 结构检查失败（备份前已拦截）: %s: %s' % (rel, e))

    scripts_dir = os.path.join(staging, 'scripts')
    if os.path.isdir(scripts_dir):
        for name in sorted(os.listdir(scripts_dir)):
            if not name.lower().endswith('.py'):
                continue
            p = os.path.join(scripts_dir, name)
            if not os.path.isfile(p):
                continue
            try:
                raw = open(p, 'rb').read()
                enc, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
                src = raw.decode(enc)
                ast.parse(src, filename='scripts/' + name)
            except Exception as e:
                raise UpdateError('Python 语法检查失败（备份前已拦截）: scripts/%s: %s' % (name, e))


# ===== 备份 / 写入 / 路径自适应 =====

def unique_backup_dir(pipeline_root):
    root = os.path.join(pipeline_root, BACKUP_DIR_NAME)
    os.makedirs(root, exist_ok=True)
    base = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    cand = base
    i = 1
    while os.path.exists(os.path.join(root, cand)):
        cand = '%s-%d' % (base, i)
        i += 1
    return os.path.join(root, cand)


def write_backup_manifest(backup_dir, plan, files):
    data = {
        'created': datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        'tool': 'apply_update_package.py',
        'version': plan.get('version', ''),
        'workspace': plan.get('workspace', ''),
        'pipeline_root': plan.get('pipeline_root', ''),
        'files': files,
    }
    path = os.path.join(backup_dir, 'backup-manifest.json')
    fd, tmp = tempfile.mkstemp(dir=backup_dir, prefix='.backup-manifest.', suffix='.tmp')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write('\n')
        os.replace(tmp, path)
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    return path


def _parse_ts(text):
    for fmt in ('%Y-%m-%d %H:%M:%S', '%Y-%m-%dT%H:%M:%S', '%Y-%m-%d %H:%M',
                '%Y-%m-%dT%H:%M:%S%z', '%Y-%m-%dT%H:%M:%S.%f%z'):
        try:
            s = str(text).strip()
            if s.endswith('Z'):
                s = s[:-1] + '+00:00'
            return datetime.datetime.strptime(s, fmt).timestamp()
        except (ValueError, TypeError):
            continue
    return None


# 1105：overlay 数据源＝_hotfix（register_external_hotfix.py 登记的「手工直推外部机」通道）。
# 1208：_geo-hotfix/state.json 已移出——geo-1008 车道退役（配图三类不再发到客户机）。
#   rules 快车道仍写同一份账本（pull_rules.ps1 的防降级读它），但 apply 不再把它当 overlay：
#   规则件由 04:20 的 rules 拉取自行校正，包覆盖后当天班前会重新落下。
HOTFIX_OVERLAY_SOURCES = ('_hotfix/state.json',)


def _hotfix_overlay(plan):
    """Return {abs_target_normcase: sha256} or {} when absent.

    A plain package apply stays byte-for-byte unchanged on machines that never
    pulled/registered a hotfix; a registered hotfix newer than the package wins.
    """
    ws = plan['workspace']
    pkg = _parse_ts(plan.get('packed_at') or '')
    out = {}
    for src in HOTFIX_OVERLAY_SOURCES:
        path = os.path.join(ws, *src.split('/'))
        if not os.path.isfile(path):
            continue
        try:
            with open(path, encoding='utf-8-sig') as f:
                data = json.load(f)
            built = _parse_ts((data or {}).get('builtAt') or '')
            if pkg is not None and built is not None and built <= pkg + 60:
                continue   # 这个源的 hotfix 不比包新：不生效，让包赢
            for rel, rec in ((data or {}).get('files') or {}).items():
                rel = normalize_rel(rel)
                abs_p = os.path.normcase(os.path.abspath(os.path.join(ws, rel.replace('/', os.sep))))
                sha = (rec or {}).get('sha256') if isinstance(rec, dict) else rec
                if sha:
                    out[abs_p] = str(sha).lower()
        except (OSError, ValueError, TypeError):
            continue
    return out


def compute_keep_overlay(plan):
    """Return (keep_overlay, keep_deletes, same).

    keep_overlay: local file matches a hotfix-delivered sha and the hotfix is
    newer than the package -> do not overwrite it (the hotfix is the authority).
    same: local file already equals the package -> skip write to avoid churn.
    """
    keep = set()
    keep_del = set()
    same = set()
    overlay = _hotfix_overlay(plan)
    for ent in plan['entries']:
        rel = normalize_rel(ent['rel'])
        target = payload_target(rel, plan['workspace'], plan['pipeline_root'])
        if not os.path.isfile(target):
            continue
        try:
            n, digest = sha256_file(target)
        except OSError:
            continue
        if n == ent['size'] and digest == ent['sha256']:
            same.add(rel)
            continue
        key = os.path.normcase(os.path.abspath(target))
        if overlay.get(key) == digest:
            keep.add(rel)
    for rel in plan.get('deletes') or []:
        rel = normalize_rel(rel)
        target = payload_target(rel, plan['workspace'], plan['pipeline_root'])
        key = os.path.normcase(os.path.abspath(target))
        if os.path.isfile(target) and key in overlay:
            keep_del.add(rel)
    return keep, keep_del, same


def _dirty_paths(ws):
    """工作区未提交路径集合（含未跟踪）；非 git 仓库/取不到返回 None。一次 porcelain 取全量。"""
    try:
        p = subprocess.run(['git', '-C', ws, 'status', '--porcelain=v1', '-z'],
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=180)
    except (OSError, subprocess.SubprocessError):
        return None
    if p.returncode != 0:
        return None
    paths = set()
    for item in p.stdout.decode('utf-8', 'replace').split('\0'):
        if len(item) > 3:
            paths.add(item[3:].replace('\\', '/').casefold())
    return paths


def local_edit_overlaps(plan, pipeline_root):
    """apply 自检（1109）：本次要覆盖的文件里，哪些在本机是**未提交改动**。

    两条判据分工，各管一段，缺一段就有盲区：
      · 出包侧（公司机）：拦「客户机已提交、公司机没有」的领先改动 ——
        scripts/check_customer_baseline_drift.py，挂在 make_update_package / hotfix_publish 之前；
      · 落盘侧（本脚本）：拦「本机还没提交」的改动 —— 这类改动永远不会进任何 bundle，
        出包侧根本看不见，只能在这里拦。
    1109 之前它们是「静默进 _update-backup、没人知道要去看」。判据只用一次 git status 求交，
    不逐件起 git 进程（900 件逐件查要一分钟以上）。
    """
    dirty = _dirty_paths(plan['workspace'])
    if not dirty:
        return []
    skip = set(plan.get('skipped') or [])
    out = []
    for ent in plan.get('entries') or []:
        rel = normalize_rel(ent['rel'])
        if rel in skip:
            continue
        target = payload_target(rel, plan['workspace'], pipeline_root)
        ws_rel = os.path.relpath(target, plan['workspace']).replace('\\', '/')
        if ws_rel.casefold() in dirty:
            out.append({'rel': rel, 'wsRel': ws_rel})
    return out


def backup_targets(plan, pipeline_root):
    """备份将被覆盖的现有文件到 _update-backup/<ts>/，返回 (backup_dir, files)。"""
    bdir = unique_backup_dir(pipeline_root)
    files = []
    # same 文件也要备份：adapt_workspace_files 可能改写 config.json/bat 的路径
    skip = set(plan.get('keep_overlay') or [])
    skip_del = set(plan.get('skipped_deletes') or [])
    try:
        for ent in plan['entries']:
            rel = normalize_rel(ent['rel'])
            if rel in skip:
                continue
            if is_protected_payload(rel):
                raise UpdateError('拒绝写入受保护路径: %s' % rel)
            target = payload_target(rel, plan['workspace'], pipeline_root)
            existed = os.path.isfile(target)
            if existed:
                size = os.path.getsize(target)
                n, digest = sha256_file(target)
                if n != size:
                    raise UpdateError('备份前复核失败（大小变化）: %s' % rel)
                bpath = target_under(bdir, rel)
                os.makedirs(os.path.dirname(bpath), exist_ok=True)
                shutil.copy2(target, bpath)
                bn, bdigest = sha256_file(bpath)
                if bn != n or bdigest != digest:
                    raise UpdateError('备份副本校验失败: %s' % rel)
                files.append({'rel': rel, 'sha256': digest, 'existed': True, 'size': size})
            else:
                files.append({'rel': rel, 'sha256': None, 'existed': False, 'size': None})
        # 1029 E4：DELETE 目标也要进备份清单，回滚才能把它们恢复。
        for rel in plan.get('deletes') or []:
            rel = normalize_rel(rel)
            if rel in skip_del:
                continue
            if is_protected_payload(rel):
                raise UpdateError('拒绝删除受保护路径: %s' % rel)
            target = payload_target(rel, plan['workspace'], pipeline_root)
            if not os.path.isfile(target):
                continue
            size = os.path.getsize(target)
            n, digest = sha256_file(target)
            if n != size:
                raise UpdateError('备份前复核失败（大小变化）: %s' % rel)
            bpath = target_under(bdir, rel)
            os.makedirs(os.path.dirname(bpath), exist_ok=True)
            shutil.copy2(target, bpath)
            bn, bdigest = sha256_file(bpath)
            if bn != n or bdigest != digest:
                raise UpdateError('备份副本校验失败: %s' % rel)
            files.append({'rel': rel, 'sha256': digest, 'existed': True, 'size': size})
        # 1109：先算「本机未提交改动」与本次覆盖目标的交集，再交给备份清单——
        # 写进备份目录（local-edits.json）才留得下取证：三天后没人记得当时盖了什么。
        overlaps = local_edit_overlaps(plan, pipeline_root)
        plan['_local_edits'] = overlaps
        if overlaps:
            with open(os.path.join(bdir, 'local-edits.json'), 'w', encoding='utf-8', newline='\n') as f:
                json.dump({'created': datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
                           'note': '本次 apply 覆盖掉的本机未提交改动（原件在同目录的备份树里）',
                           'files': overlaps}, f, ensure_ascii=False, indent=2)
                f.write('\n')
        write_backup_manifest(bdir, plan, files)
    except Exception:
        shutil.rmtree(bdir, ignore_errors=True)
        raise
    return bdir, files


def write_staged(plan, staging, pipeline_root):
    count = 0
    skip = set(plan.get('skipped') or [])
    skip_del = set(plan.get('skipped_deletes') or [])
    for ent in plan['entries']:
        rel = normalize_rel(ent['rel'])
        if rel in skip:
            continue
        if is_protected_payload(rel):
            raise UpdateError('拒绝写入受保护路径: %s' % rel)
        src = target_under(staging, rel)
        if not os.path.isfile(src):
            raise UpdateError('staging 缺少文件: %s' % rel)
        target = payload_target(rel, plan['workspace'], pipeline_root)
        parent = os.path.dirname(target)
        os.makedirs(parent, exist_ok=True)   # 父路径是文件时这里抛错 → 触发自动回滚
        fd, tmp = tempfile.mkstemp(dir=parent, prefix='.' + os.path.basename(target) + '.', suffix='.tmp')
        try:
            with os.fdopen(fd, 'wb') as out, open(src, 'rb') as inp:
                shutil.copyfileobj(inp, out, 1 << 20)
                out.flush()
                os.fsync(out.fileno())
            os.replace(tmp, target)
        except Exception:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise
        count += 1
    # 1029 E4：payload 写完后再删 DELETE 目标；删除失败会抛错并触发自动回滚。
    for rel in plan.get('deletes') or []:
        rel = normalize_rel(rel)
        if rel in skip_del:
            continue
        target = payload_target(rel, plan['workspace'], pipeline_root)
        if os.path.isfile(target):
            os.remove(target)
    return count


def verify_written(plan, pipeline_root):
    skip = set(plan.get('skipped') or [])
    skip_del = set(plan.get('skipped_deletes') or [])
    for ent in plan['entries']:
        if normalize_rel(ent['rel']) in skip:
            continue
        target = payload_target(ent['rel'], plan['workspace'], pipeline_root)
        if not os.path.isfile(target):
            raise UpdateError('写入后文件不存在: %s' % ent['rel'])
        n, digest = sha256_file(target)
        if n != ent['size'] or digest != ent['sha256']:
            raise UpdateError('写入后 hash 复核失败: %s' % ent['rel'])
    for rel in plan.get('deletes') or []:
        rel = normalize_rel(rel)
        if rel in skip_del:
            continue
        target = payload_target(rel, plan['workspace'], pipeline_root)
        if os.path.exists(target):
            raise UpdateError('DELETE 目标仍存在（删除失败）: %s' % rel)


def merge_machine_local_config(plan, backup_dir, pipeline_root):
    """把 config.json 里属于本机的键从备份值写回，返回保留的键名。

    config.json 既是代码配置（平台/行为/路径）又混着本机运行配置（portBand/回收例外/GEO 实例/
    USB 刷新格）。整份覆盖会让客户机的端口段或回收策略被开发机值盖掉，且不报错。
    """
    rels = {normalize_rel(e['rel']) for e in plan['entries']}
    if 'config.json' not in rels:
        return []
    local = os.path.join(backup_dir, 'config.json')
    if not os.path.isfile(local):
        return []
    target = os.path.join(pipeline_root, 'config.json')
    try:
        with open(local, encoding='utf-8-sig') as f:
            old = json.load(f)
        with open(target, encoding='utf-8-sig') as f:
            new = json.load(f)
    except (OSError, ValueError) as e:
        raise UpdateError('config.json 合并本机键失败（本机备份或包内文件不是有效 JSON）: %s' % e)
    if not isinstance(old, dict) or not isinstance(new, dict):
        raise UpdateError('config.json 顶层不是对象，拒绝合并本机键')
    kept = [k for k in CONFIG_LOCAL_KEYS if k in old]
    if not kept:
        return []
    for k in kept:
        new[k] = old[k]
    parent = os.path.dirname(target)
    fd, tmp = tempfile.mkstemp(dir=parent, prefix='.config.json.', suffix='.merge')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as f:
            json.dump(new, f, ensure_ascii=False, indent=2)
            f.write('\n')
        os.replace(tmp, target)
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    return kept


def adapt_paths(path, ws_root=None):
    """把文件里的开发机绝对路径改写为本机实际路径。⚠ 按文件类型选斜杠风格:
    .json 里裸反斜杠是非法转义(0907 沙盒实测)——json 用正斜杠,bat 用反斜杠"""
    home = os.path.expanduser('~').rstrip('\\')
    ws = os.path.abspath(ws_root) if ws_root else os.path.dirname(script_dir())
    if path.lower().endswith('.bat'):
        home_bs = home.replace('/', '\\')   # ⚠ expanduser 可能返回正斜杠(0907 沙盒实测),bat 匹配需归一化
        pairs = []
        for dev in DEV_WS_ALIASES:
            pairs.append((dev.replace('/', '\\'), ws))
            pairs.append((dev, ws.replace('\\', '\\\\')))
        pairs.append((home_bs + '\\.workbuddy', os.path.join(ws, '.workbuddy')))
    else:
        home_fs = home.replace('\\', '/')
        pairs = []
        for dev in DEV_WS_ALIASES:
            pairs.append((dev, ws.replace('\\', '/')))
            pairs.append((dev.replace('/', '\\'), ws.replace('\\', '/')))
        pairs.append((home_fs + '/.workbuddy', os.path.join(ws, '.workbuddy').replace('\\', '/')))
    s = open(path, encoding='utf-8', newline='').read()
    orig = s
    for old, new in pairs:
        if os.path.normcase(old) != os.path.normcase(new):
            s = s.replace(old, new).replace(old.lower(), new).replace(old.upper(), new)
    if s != orig:
        open(path, 'w', encoding='utf-8', newline='').write(s)
        return True
    return False


def adapt_workspace_files(plan):
    pipeline = plan['pipeline_root']
    rels = {e['rel'] for e in plan['entries']}
    skip = set(plan.get('keep_overlay') or [])
    adapted = []
    for fname in ('config.json', 'start-auth-manager.bat'):
        if fname not in rels or fname in skip:
            continue
        p = os.path.join(pipeline, fname)
        if os.path.isfile(p) and adapt_paths(p, plan['workspace']):
            adapted.append(fname)
    return adapted


def parse_runtime_configs(plan):
    rels = {e['rel'] for e in plan['entries']}
    for fname in ('config.json', 'VERSION.json', 'package.json'):
        if fname not in rels:
            continue
        p = os.path.join(plan['pipeline_root'], fname)
        if not os.path.isfile(p):
            raise UpdateError('更新后缺少关键文件: %s' % fname)
        try:
            with open(p, encoding='utf-8-sig') as f:
                json.load(f)
        except Exception as e:
            raise UpdateError('更新后 %s 解析失败（将按备份回滚）: %s' % (fname, e))


# ===== 回滚（自动回滚与 --rollback 共用） =====

def rollback_from_backup(backup_dir, workspace, allow_foreign=False):
    """按 backup-manifest.json 回滚；先核对全部备份 hash，再恢复/删除。

    返回 {'restored','deleted','failed','errors','verified','warnings',...}。
    备份目录/清单不可用、清单路径越界、备份 hash 不符 → 抛 UpdateError（此时不写任何目标）。
    """
    if not backup_dir:
        raise UpdateError('必须提供备份目录')
    bdir = os.path.abspath(os.path.expanduser(backup_dir))
    if not os.path.isdir(bdir):
        raise UpdateError('备份目录不存在: %s' % bdir)
    mf = os.path.join(bdir, 'backup-manifest.json')
    if not os.path.isfile(mf):
        raise UpdateError('备份目录缺少 backup-manifest.json: %s' % mf)
    try:
        with open(mf, encoding='utf-8-sig') as f:
            data = json.load(f)
    except Exception as e:
        raise UpdateError('backup-manifest.json 无法解析: %s' % e)
    if not isinstance(data, dict):
        raise UpdateError('backup-manifest.json 顶层必须是对象')
    files = data.get('files')
    if not isinstance(files, list):
        raise UpdateError('backup-manifest.json 缺少 files 列表')
    ws, pipeline = resolve_workspace(workspace)
    warnings = []
    recorded_ws = data.get('workspace') or ''
    if not isinstance(recorded_ws, str):
        recorded_ws = ''
    if recorded_ws and os.path.normcase(os.path.abspath(recorded_ws)) != os.path.normcase(ws):
        msg = '备份记录的工作空间是 %s，本次恢复到 %s' % (recorded_ws, ws)
        if not allow_foreign:
            # 1029 E11：A 机备份恢复到 B 机当前树会把 B 的文件换成 A 的版本；旧实现只 warn
            # 却照样 verified=True exit 0，操作者以为成功。
            raise UpdateError(msg + '；这看起来是另一台机器的备份。确认要在本机恢复请加 --allow-foreign-backup')
        warnings.append(msg)

    prepared = []
    seen = {}
    for item in files:
        if not isinstance(item, dict):
            raise UpdateError('backup-manifest.json 的 files 项不是对象')
        rel = normalize_rel(item.get('rel'))
        if is_protected_payload(rel):
            raise UpdateError('拒绝回滚受保护路径: %s' % rel)
        key = rel.casefold()
        if key in seen:
            raise UpdateError('backup-manifest.json 重复条目: %s' % rel)
        seen[key] = True
        if 'existed' not in item or not isinstance(item.get('existed'), bool):
            raise UpdateError('备份清单条目缺少布尔 existed: %s' % rel)
        existed = item['existed']
        sha = item.get('sha256')
        size = item.get('size')
        if existed:
            if not isinstance(sha, str) or not RE_SHA256.match(sha):
                raise UpdateError('备份清单缺少合法 sha256: %s' % rel)
            if not isinstance(size, int) or isinstance(size, bool) or size < 0:
                raise UpdateError('备份清单缺少原大小: %s' % rel)
            bpath = target_under(bdir, rel)
            if not os.path.isfile(bpath):
                raise UpdateError('备份文件缺失: %s' % rel)
            n, digest = sha256_file(bpath)
            if digest.lower() != sha.lower():
                raise UpdateError('备份文件自身 hash 不匹配（拒绝回滚，目标未改动）: %s' % rel)
            if n != size:
                raise UpdateError('备份文件大小不匹配（拒绝回滚，目标未改动）: %s' % rel)
        prepared.append({'rel': rel, 'existed': existed, 'sha256': sha, 'size': size})

    restored = 0
    deleted = 0
    errors = []
    ws_root = os.path.dirname(os.path.abspath(pipeline))
    for item in prepared:
        rel = item['rel']
        target = payload_target(rel, ws_root, pipeline)
        try:
            if item['existed']:
                src = target_under(bdir, rel)
                parent = os.path.dirname(target)
                os.makedirs(parent, exist_ok=True)
                fd, tmp = tempfile.mkstemp(dir=parent, prefix='.' + os.path.basename(target) + '.', suffix='.rollback')
                try:
                    with os.fdopen(fd, 'wb') as out, open(src, 'rb') as inp:
                        shutil.copyfileobj(inp, out, 1 << 20)
                        out.flush()
                        os.fsync(out.fileno())
                    os.replace(tmp, target)
                except Exception:
                    try:
                        os.remove(tmp)
                    except OSError:
                        pass
                    raise
                restored += 1
            else:
                # 只删本次可能新建的文件/符号链接；目标原本是目录则保留（不是本次创建）。
                if os.path.isfile(target) or os.path.islink(target):
                    os.remove(target)
                    deleted += 1
        except Exception as e:
            errors.append('%s: %s' % (rel, e))

    # 回滚后复验（恢复的 hash 必须对；标 existed=false 的不应再有文件）
    for item in prepared:
        rel = item['rel']
        target = payload_target(rel, ws_root, pipeline)
        try:
            if item['existed']:
                if not os.path.isfile(target):
                    raise UpdateError('恢复后文件不存在')
                n, digest = sha256_file(target)
                if digest.lower() != str(item['sha256']).lower():
                    raise UpdateError('恢复后 hash 不匹配')
                if isinstance(item['size'], int) and n != item['size']:
                    raise UpdateError('恢复后大小不匹配')
            else:
                if os.path.isfile(target) or os.path.islink(target):
                    raise UpdateError('本次新建文件仍存在')
        except Exception as e:
            errors.append('%s: %s' % (rel, e))

    verified = len(errors) == 0
    return {
        'backup_dir': bdir,
        'workspace': ws,
        'pipeline_root': pipeline,
        'created': str(data.get('created') or ''),
        'version': str(data.get('version') or ''),
        'files': len(prepared),
        'restored': restored,
        'deleted': deleted,
        'failed': len(errors),
        'errors': errors,
        'verified': verified,
        'warnings': warnings,
    }


# ===== 应用主流程 =====

def print_manual_recovery(backup_dir, workspace):
    print('   备份目录: %s' % backup_dir)
    print('   人工恢复命令:')
    print('     "%s" "%s" --rollback "%s" --workspace "%s"'
          % (sys.executable, os.path.abspath(__file__), backup_dir, workspace))
    print('   若 9876 授权中心仍在运行，请先关闭它，或在命令末尾加 --force。')


def apply_plan(plan, force=False, overwrite_newer=False):
    """执行 plan（调用方已完成预检）；成功 0，失败已回滚 1，回滚复验失败 2。"""
    ws = plan['workspace']
    pipeline = plan['pipeline_root']
    staging = tempfile.mkdtemp(prefix='publishcenter-update-')
    backup_dir = None
    writes_started = False
    try:
        extract_verified(plan['zip_path'], plan, staging)
        print('  已解压到系统 TEMP 独立 staging，并复核全部 size/sha256')
        check_payload_syntax(staging, ws)
        print('  关键文件语法/结构检查通过')
        keep_newer, keep_del, same = set(), set(), set()
        if not overwrite_newer:
            keep_newer, keep_del, same = compute_keep_overlay(plan)
        plan['keep_overlay'] = keep_newer
        plan['same'] = same
        plan['skipped'] = keep_newer | same
        plan['skipped_deletes'] = keep_del
        if plan['skipped'] or keep_del:
            print('  按热修覆盖优先保留 %d 个文件（热修覆盖优先；--overwrite-newer 可强制）'
                  % (len(plan['skipped']) + len(keep_del)))
            for rel in sorted(plan['skipped'])[:10]:
                print('    skip: ' + rel)
            for rel in sorted(keep_del)[:5]:
                print('    keep-delete: ' + rel)
        # 预检到写盘之间可能有人把授权中心又拉起来；备份前再确认一次（--force 跳过）。
        if not force and port9876_open():
            raise UpdateError('授权中心在预检后启动(9876)，已停止在备份/写入之前；'
                              '请关闭它后重试，或加 --force')
        # 1208 差异包：预检后到真正写盘前可能又有人改了文件；再核一次基线，
        # 不符就停在备份之前（此时一个目标字节都还没动）。
        if plan.get('delta_baseline'):
            bad = check_delta_baseline(plan['delta_baseline'], ws, pipeline)
            if bad:
                raise UpdateError('差异包基线在预检后发生变化（%d 件不符，如 %s），已停在写入之前；'
                                  '请改用全量更新包。' % (len(bad), bad[0][0]))
        backup_dir, _files = backup_targets(plan, pipeline)
        print('  已备份现有文件 -> %s' % backup_dir)
        # 1109：把「覆盖掉的本机未提交改动」喊出来——以前它们静默进备份目录，没人知道要去看。
        le = plan.get('_local_edits') or []
        if le:
            print('⚠ 本机有 %d 个文件在 apply 前是**未提交改动**，本次会被覆盖（原件已在上面的备份目录里）：'
                  % len(le))
            for x in le[:15]:
                print('    ' + x['wsRel'])
            if len(le) > 15:
                print('    …（其余 %d 件见 %s\\local-edits.json）' % (len(le) - 15, backup_dir))
            print('  若那是有意的修复：备份目录取回 → git commit → 回流公司机（不回流，下次打包还会盖掉）。')
        writes_started = True
        n = write_staged(plan, staging, pipeline)
        verify_written(plan, pipeline)
        kept = merge_machine_local_config(plan, backup_dir, pipeline)
        adapted = adapt_workspace_files(plan)
        parse_runtime_configs(plan)
        print('✅ 已更新 %d 个文件（跳过 %d 个热修覆盖/已一致）' % (n, len(plan.get('skipped') or []) + len(plan.get('skipped_deletes') or [])))
        print('路径自适应: ' + (', '.join(adapted) if adapted else '无需改写(路径一致)'))
        if kept:
            print('本机 config.json 键已保留: ' + ', '.join(kept))
        print('-' * 56)
        print('更新后检查清单:')
        print(' 1) 双击 start-auth-manager.bat 重启发布中心,页面头部应显示新版本号')
        print(' 2) 回滚: python scripts/apply_update_package.py --rollback "%s"' % backup_dir)
        print(' 3) profiles 登录态/授权状态/断点数据均未受影响')
        return 0
    except Exception as e:
        if writes_started and backup_dir:
            print('❌ 应用失败: %s' % e)
            print('开始按备份自动回滚 ...')
            try:
                res = rollback_from_backup(backup_dir, ws)
            except UpdateError as re:
                print('❌ 自动回滚不可用: %s' % re)
                print_manual_recovery(backup_dir, ws)
                return 2
            print('回滚结果: 恢复 %d 个, 删除本次新建 %d 个, 失败 %d 个'
                  % (res['restored'], res['deleted'], res['failed']))
            if res['verified']:
                print('✅ 已自动回滚到更新前状态（原文件字节已恢复，本次新建文件已删除）')
                print('   备份保留在: %s' % backup_dir)
                return 1
            for err in res['errors']:
                print('  ❌ ' + err)
            print('❌ 自动回滚后复验失败，请人工处理')
            print_manual_recovery(backup_dir, ws)
            return 2
        raise
    finally:
        shutil.rmtree(staging, ignore_errors=True)


# ===== CLI =====

USAGE = """用法:
  python scripts/apply_update_package.py [<更新包zip>] [--force] [--force-old] [--strict-base] [--force-unknown] [--overwrite-newer]
  python scripts/apply_update_package.py <更新包zip> --verify-only
  python scripts/apply_update_package.py --rollback <backup-dir> [--force] [--allow-foreign-backup]
  通用: --workspace <工作空间根>（测试/演练用，默认按脚本位置反推）
  --strict-base: 包内底座指纹与本机不一致就拒绝（新机/换底座时用；默认只告警）
  --force-unknown: 包内与文件名都读不出版本时仍应用（默认拒绝，防静默降级）
  --allow-foreign-backup: 备份记录的 workspace 与本机不同时仍回滚（默认拒绝，防把 A 机备份灌进 B 机）
  --overwrite-newer: 忽略 _hotfix/state.json 的热修覆盖（默认保留手工直推的最新文件）
"""


def parse_args(argv):
    opts = {'workspace': None, 'rollback': None, 'verify_only': False,
            'force': False, 'force_old': False, 'strict_base': False,
            'force_unknown': False, 'allow_foreign_backup': False, 'overwrite_newer': False,
            'package': None, 'help': False}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ('-h', '--help'):
            opts['help'] = True
            i += 1
        elif a == '--workspace':
            if i + 1 >= len(argv):
                raise UpdateError('--workspace 需要一个目录参数')
            opts['workspace'] = argv[i + 1]
            i += 2
        elif a.startswith('--workspace='):
            opts['workspace'] = a.split('=', 1)[1]
            i += 1
        elif a == '--rollback':
            if i + 1 >= len(argv):
                raise UpdateError('--rollback 需要一个备份目录参数')
            opts['rollback'] = argv[i + 1]
            i += 2
        elif a.startswith('--rollback='):
            opts['rollback'] = a.split('=', 1)[1]
            i += 1
        elif a == '--verify-only':
            opts['verify_only'] = True
            i += 1
        elif a == '--force':
            opts['force'] = True
            i += 1
        elif a == '--force-old':
            opts['force_old'] = True
            i += 1
        elif a == '--strict-base':
            opts['strict_base'] = True
            i += 1
        elif a == '--force-unknown':
            opts['force_unknown'] = True
            i += 1
        elif a == '--overwrite-newer':
            opts['overwrite_newer'] = True
            i += 1
        elif a == '--allow-foreign-backup':
            opts['allow_foreign_backup'] = True
            i += 1
        elif a.startswith('-'):
            raise UpdateError('未知参数: %s' % a)
        else:
            if opts['package'] is not None:
                raise UpdateError('只能指定一个更新包')
            opts['package'] = a
            i += 1
    if opts['rollback'] and opts['package']:
        raise UpdateError('--rollback 不能同时指定更新包')
    if opts['rollback'] and opts['verify_only']:
        raise UpdateError('--rollback 不能与 --verify-only 同时使用')
    return opts


def cli_rollback(opts):
    try:
        ws, pipeline = resolve_workspace(opts['workspace'])
    except UpdateError as e:
        print('❌ 回滚不可用: %s' % e)
        return 2
    if not opts['force'] and port9876_open():
        print('❌ 授权中心正在运行(9876)。回滚会覆盖代码文件，请先关闭它；强制回滚请加 --force')
        return 2
    bdir = os.path.abspath(os.path.expanduser(opts['rollback']))
    print('回滚备份:', bdir)
    try:
        with workspace_apply_lock(pipeline):
            res = rollback_from_backup(bdir, ws, allow_foreign=opts['allow_foreign_backup'])
    except UpdateError as e:
        print('❌ 回滚不可用: %s' % e)
        return 2
    except Exception as e:
        print('❌ 回滚失败（未预期）: %s' % e)
        return 2
    print('  备份创建: %s  |  应用版本: %s'
          % (res.get('created') or '(未记录)', res.get('version') or '(未记录)'))
    for w in res.get('warnings') or []:
        print('⚠ ' + w)
    for err in res['errors']:
        print('  ❌ ' + err)
    print('回滚结果: 恢复 %d 个, 删除本次新建 %d 个, 失败 %d 个'
          % (res['restored'], res['deleted'], res['failed']))
    if res['verified']:
        print('✅ 回滚完成并已逐文件复验（可重复执行）')
        return 0
    print('❌ 回滚未完全成功；备份目录保留，可修复后重跑同一命令')
    return 2


def cli_apply(opts):
    try:
        ws, _pipeline = resolve_workspace(opts['workspace'])
    except UpdateError as e:
        print('❌ %s' % e)
        return 1
    explicit = opts['package'] is not None
    zpath = opts['package'] or latest_package(ws)
    if not zpath:
        print('❌ 未找到更新包: 请把 PublishCenter-update-*.zip 放入 %s' % os.path.join(ws, '发布更新包'))
        return 1
    zpath = os.path.abspath(os.path.expanduser(zpath))
    print('更新包:', os.path.basename(zpath))
    try:
        plan = preflight_package(zpath, workspace=ws, force=opts['force'],
                                 force_old=opts['force_old'], explicit=explicit,
                                 check_service=True, strict_base=opts['strict_base'],
                                 force_unknown=opts['force_unknown'])
    except UpdateError as e:
        print('❌ 预检失败: %s' % e)
        return 1
    except Exception as e:
        print('❌ 预检失败（未预期）: %s' % e)
        return 1
    dv = plan.get('declared_versions') or {}
    print('  生效版本: %s（文件名 %s / 清单 %s / 锚点 %s）  |  本仓 VERSION.json: %s  |  来源: %s'
          % (plan.get('effective_version') or '(读不出)',
             dv.get('filename') or '(无)', dv.get('manifest') or '(无)', dv.get('kind') or '(无)',
             repo_version(plan['pipeline_root']) or '(读不到)',
             plan['origin']))
    for w in plan.get('warnings') or []:
        print('  ⚠ ' + w)
    if plan.get('delta_baseline'):
        db = plan['delta_baseline']
        print('  差异包：基线版本 %s（%s），已核对 %d 个未变动文件与本机一致'
              % (db.get('packageVersion') or '?', db.get('baselineSource') or '?',
                 plan.get('delta_baseline_files') or 0))
    print('预检通过: %d 个文件, 共 %.1f KB（9876/路径/集合/MANIFEST/hash/磁盘余量）'
          % (plan['file_count'], plan['total_bytes'] / 1024.0))
    if opts['verify_only']:
        print('✅ --verify-only: 仅预检，未创建备份、未写入任何目标文件'
              '（语法/结构检查在正式应用时执行）')
        return 0
    try:
        with workspace_apply_lock(plan['pipeline_root']):
            return apply_plan(plan, force=opts['force'], overwrite_newer=opts['overwrite_newer'])
    except UpdateError as e:
        print('❌ 更新失败: %s' % e)
        return 1
    except Exception as e:
        print('❌ 更新失败（未预期）: %s' % e)
        return 1


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    try:
        opts = parse_args(argv)
    except UpdateError as e:
        print('❌ %s' % e)
        print(USAGE)
        return 1
    if opts['help']:
        print(USAGE)
        return 0
    if opts['rollback']:
        return cli_rollback(opts)
    return cli_apply(opts)


if __name__ == '__main__':
    sys.exit(main())
