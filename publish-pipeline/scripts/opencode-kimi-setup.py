#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# opencode-kimi-setup.py —— 「已登录某 provider 的机器」→「目标 opencode」的凭据搬运 + 自定义 provider 生成。
#
# 背景（1103）：opencode-go 弃用（额度 429 + 发票/报销口径，用户定），示例企业A顺企班创作模型切到 kimi
# （kimi-code-plan-cn/kimi-for-coding，K2.8）；同日晚 kimi 的 5 小时窗口额度用完，再切基元律动
# deepseek（token-rhythnm/deepseek-v4.1-flash-1017）。示例企业A机 opencode（10-30 版）模型目录旧，认不出
# credential 表里的新 provider（报 provider.no-route），所以不走「搬 credential 行」，而是在
# ~/.config/opencode/opencode.json 定义**自定义 provider**（baseURL + apiKey 直配）；provider id +
# 模型 id 正好拼成 sq_daily_run.js 的默认模型名，班代码零改动。
# 默认参数＝kimi（最常见用例）；--provider/--model/--base-url/--npm 可切换任意 OpenAI/Anthropic 兼容供应商。
#
# 用法（导出机/目标机各自跑本脚本；凭据 JSON 走安全通道手工传，用完即删，勿入 git、勿落工作空间）：
#   导出（在已登录的机器上，如公司机）：
#     runtime\python\python.exe publish-pipeline\scripts\opencode-kimi-setup.py --export > cred.json
#     …换供应商时加：--provider token-rhythnm
#   导入（在目标机上，凭据 JSON 已在手，如经 C:\Windows\Temp）：
#     runtime\python\python.exe publish-pipeline\scripts\opencode-kimi-setup.py --import C:\Windows\Temp\cred.json
#     …基元律动示例：
#       --provider token-rhythnm --model deepseek-v4.1-flash-1017 \
#       --base-url https://tokenrhythm.studio/v1 --npm @ai-sdk/openai-compatible \
#       --name "基元律动" --context 400000 --output 131072
#   或直接给 key（不落历史文件）：
#     runtime\python\python.exe publish-pipeline\scripts\opencode-kimi-setup.py --key sk-...
# ⚠ 1105 kimi 端点定案：api.kimi.com/coding 是 OpenAI 兼容协议，必须 @ai-sdk/openai-compatible + baseURL 带 /v1——
#    原 anthropic 包/无 /v1 的写法会在网关报 404 resource_not_found（opencode 侧显示 provider.invalid-request），
#    1105 凌晨整班 7 小时空转的根因。基元律动同走 OpenAI 兼容。
import argparse
import json
import os
import sqlite3
import sys

DB = os.path.expanduser(r'~\.local\share\opencode\opencode.db')
CFG = os.path.expanduser(r'~\.config\opencode\opencode.json')

# 默认＝kimi（1103 首个用例）；--provider 等参数可覆盖
DEFAULTS = {
    'provider': 'kimi-code-plan-cn',
    'model': 'kimi-for-coding',
    'base_url': 'https://api.kimi.com/coding/v1',
    'npm': '@ai-sdk/openai-compatible',
    'name': 'Kimi Code Plan CN',
    'context': 1048576,
    'output': 131072,
}


def export_cred(provider):
    if not os.path.exists(DB):
        sys.exit('opencode db not found: ' + DB)
    con = sqlite3.connect('file:%s?mode=ro' % DB, uri=True)
    row = con.execute(
        'SELECT value FROM credential WHERE integration_id=? AND active=1', (provider,)
    ).fetchone()
    con.close()
    if not row:
        sys.exit('credential row %s not found in %s' % (provider, DB))
    value = json.loads(row[0])
    if value.get('type') != 'key' or not str(value.get('key', '')).startswith('sk'):
        sys.exit('unexpected credential shape: type=%s' % value.get('type'))
    json.dump({'provider': provider, 'type': 'key', 'key': value['key']},
              sys.stdout, ensure_ascii=False)
    sys.stdout.write('\n')


def write_provider(a, key, src_label):
    cfg_path = a.config
    os.makedirs(os.path.dirname(cfg_path), exist_ok=True)
    cfg = {}
    if os.path.exists(cfg_path):
        try:
            with open(cfg_path, encoding='utf-8') as f:
                cfg = json.load(f)
        except Exception:
            cfg = {}
    cfg.setdefault('$schema', 'https://opencode.ai/config.json')
    entry = {
        'name': a.name,
        'npm': a.npm,
        'options': {
            'baseURL': a.base_url,
            'apiKey': key,
        },
        'models': {
            a.model: {
                'name': a.model,
                'limit': {'context': a.context, 'output': a.output},
            },
        },
    }
    cfg.setdefault('provider', {})[a.provider] = entry
    tmp = cfg_path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(cfg, f, ensure_ascii=False, indent=1)
    os.replace(tmp, cfg_path)
    print('provider %s model %s written -> %s (key from %s)'
          % (a.provider, a.model, cfg_path, src_label))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--export', action='store_true', help='dump credential JSON to stdout')
    ap.add_argument('--import', dest='imp', metavar='CRED_JSON', help='import credential JSON file')
    ap.add_argument('--key', help='import inline key, skips JSON file')
    ap.add_argument('--provider', default=DEFAULTS['provider'])
    ap.add_argument('--model', default=DEFAULTS['model'])
    ap.add_argument('--base-url', default=DEFAULTS['base_url'])
    ap.add_argument('--npm', default=DEFAULTS['npm'])
    ap.add_argument('--name', default=DEFAULTS['name'])
    ap.add_argument('--context', type=int, default=DEFAULTS['context'])
    ap.add_argument('--output', type=int, default=DEFAULTS['output'])
    # 1103：meshc 远程通道跑在 SYSTEM 身份，expanduser('~') 会落到 systemprofile —— 必须能显式指定
    ap.add_argument('--config', default=CFG, help='opencode.json path (default: ~/.config/opencode/opencode.json)')
    a = ap.parse_args()
    if a.export:
        export_cred(a.provider)
        return
    if a.key:
        write_provider(a, a.key, '--key')
        return
    if a.imp:
        with open(a.imp, encoding='utf-8') as f:
            data = json.load(f)
        write_provider(a, data['key'], a.imp)
        return
    ap.print_help()
    sys.exit(2)


main()
