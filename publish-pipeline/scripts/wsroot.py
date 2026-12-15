# -*- coding: utf-8 -*-
"""wsroot.py —— 工作空间根路径的唯一解析器（Python 侧，与 publish-pipeline/lib/wsroot.js 同语义）

为什么要有：此前多处把工作空间根写死，复制/改名工作空间后静默读写老空间
（`md2batch.py` 读老空间的 md、把批次 JSON 写回老空间 input/）。详见 js 版头部注释。

做法：从本文件位置**向上**找第一个含 `publish-pipeline/config.json` 的祖先目录。
  ⚠ 不要改成写死 `Path(__file__).resolve().parents[2]`——对本文件成立，但 skill 脚本在
  `.workbuddy/skills/<x>/scripts/`（深度不同）就没法共用同一份。向上探测与自身深度无关。

用法：
    from wsroot import WS_ROOT, ws, TMP            # 同目录（publish-pipeline/scripts/）
    from wsroot import resolve_ws_path             # 配置里的路径落回本空间
"""
import os
from pathlib import Path

MARKER = Path('publish-pipeline') / 'config.json'


def find_root(start):
    """向上找到工作空间根；WS_ROOT 环境变量可显式覆盖（测试用）。"""
    env = os.environ.get('WS_ROOT')
    if env:
        return Path(env).resolve()
    d = Path(start).resolve()
    while True:
        if (d / MARKER).exists():
            return d
        if d.parent == d:
            raise RuntimeError(f'wsroot: 从 {start} 逐级向上都没找到工作空间根（判据＝存在 {MARKER}）')
        d = d.parent


WS_ROOT = find_root(Path(__file__).parent)


def ws(*seg):
    """拼绝对路径：ws('临时文件','a.png') → <根>/临时文件/a.png"""
    return WS_ROOT.joinpath(*seg)


TMP = ws('临时文件')

_warned = set()


def resolve_ws_path(p, label=None):
    """把配置里存的路径落到**本工作空间**（与 js 版 resolveWsPath 同语义）。

    · 相对路径              → 按本空间解析
    · 绝对且在本空间下      → 原样返回
    · 绝对且**不在**本空间下 → 按「尾部逐段试探」在本空间找同名项，找到就用并打印一行提示

    ⚠ 找不到同名项时原样返回，不猜、不静默吞——交给上层报「缺文件」，让失败可见。
    """
    if not p or not isinstance(p, str):
        return p
    q = Path(p)
    if q.is_absolute():
        try:
            rel = q.relative_to(WS_ROOT)
            return p                      # 本空间下，可用
        except ValueError:
            pass
        segs = [s for s in q.parts[1:] if s not in ('\\', '/')]   # parts[0] 是盘符/锚点
        for k in range(1, len(segs) + 1):
            cand = WS_ROOT.joinpath(*segs[-k:])
            if cand.exists():
                key = label or p
                if key not in _warned:
                    _warned.add(key)
                    print(f'⚠ {label or "路径"}：{p} 不在本工作空间（{WS_ROOT}）下，已回落到本空间同名项 {cand}')
                return str(cand)
        return p

    return str(WS_ROOT / p)


CONFIG_PATH_KEYS = ('chromePath', 'nodePath', 'browser')


def load_config(config_path=None):
    """读 publish-pipeline/config.json，并把三个路径键过一遍 resolve_ws_path。"""
    import json
    file = Path(config_path) if config_path else ws('publish-pipeline', 'config.json')
    with open(file, encoding='utf-8') as f:
        cfg = json.load(f)
    for k in CONFIG_PATH_KEYS:
        if isinstance(cfg.get(k), str):
            cfg[k] = resolve_ws_path(cfg[k], f'config.json 的 {k}')
    return cfg
