// check_tracked_secrets.js —— git 跟踪的代码/配置里不得出现真凭据（1014 新增，AGENTS.md「规则必须可机器校验」）
//
// 为什么要有这一条：仓里带后台账号与客户资料，且 0923 起会把文本层推到 U 盘裸仓。凭据入库后
//   「换个环境就失效」（DPAPI 绑定本机用户），也会随更新包/裸仓扩散到别的机器。此前只靠人肉审
//   .gitignore（cookies.json / auth-state 等已挡），**没有任何门禁回头看「已跟踪文件里是不是有值」**。
//
// 射程：只扫代码与配置（js/mjs/ts/json/py/ps1/bat/html/yml/toml/env 样例）。
//   会话存档与日志（产物库/文档/会话存档、.workbuddy/memory、CHANGELOG）不在射程内——那是过程记录，
//   里面出现的是命令回显片段，判它红只会逼人去做历史净化，那不是本门禁的目的（本门禁守的是
//   「可执行代码里躺着可用凭据」）。要查那些请另跑一次人工审阅。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\check_tracked_secrets.js            # 扫全仓跟踪文件
//   runtime\node\node.exe publish-pipeline\scripts\check_tracked_secrets.js --selftest # 证明判据能红也能绿
// 退出码：0=干净（豁免项会打出来）／1=命中未豁免／2=git 不可用（什么都没验）
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
// 射程：代码/配置（含 .env 系列——凭据最常见的落点，1102 F1 补；旧 EXT_RE 根本不扫它）
const EXT_RE = /\.(js|mjs|cjs|ts|json|py|ps1|bat|cmd|html|yml|yaml|toml|env)$/i;
const DOTENV_RE = /(^|[\\/])\.env(\.[^\\/]+)?$/i;
function inScope(file) { return EXT_RE.test(file) || DOTENV_RE.test(file); }
// 本文件自己不进扫描面：`FIXTURES` 里那些「假凭据」是为了证明每条规则**能红**而写的，长得必须像真值，
// 于是门禁扫到自己体内必然判红（1014 首次挂进 selfcheck「1ac」当晚就撞上）。红证只能放这儿——
// 挪进 ALLOW 等于让真凭据也有得抄，挪到未跟踪文件则不随包分发、换机就没了。
const SELF_REL = 'publish-pipeline/scripts/check_tracked_secrets.js';

// 凭据形状：键名 + 足够长的值。宁可宽一点（漏判比误判贵），误判走 ALLOW 逐条写明理由。
const RULES = [
  // 键名可以是 ACCESS_TOKEN / appSecret / api-key 这类带前后缀的标识符——只写 \btoken\b 会被下划线挡掉
  // （1014 自测当场抓出来的：'token 能红' 那条假凭据当时根本没命中）
  { id: 'key-assign', re: /\b[\w.-]*(api[_-]?key|apikey|secret|token|password|passwd)[\w.-]*["']?\s*[:=]\s*["'][^"'\s]{16,}["']/i },
  { id: 'cookie-value', re: /\b(set[_-]?cookie|cookie)\b["']?\s*[:=]\s*["'][^"']{40,}["']/i },
  // 1202：Authorization 头 / sessionCookie / 整段 Cookie 头。JSON 文件由 jsonFindings 做结构判定，
  // 这里主要覆盖 js/ps1/py 等文本；占位符 Bearer {ENV} 不会命中（{ 不在字符类里）。
  { id: 'authorization', re: /\bAuthorization\b["']?\s*[:=]\s*["'](?:Bearer\s+)?[A-Za-z0-9._\-]{20,}["']/i },
  { id: 'session-cookie', re: /\bsessionCookie\b["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i },
  { id: 'cookie-header', re: /\b(?:Cookie|Set-Cookie)\b["']?\s*[:=]\s*["'][^"']{40,}["']/i },
  { id: 'known-prefix', re: /\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/ },
  { id: 'pem-block', re: /-----BEGIN (RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
];

// 逐条豁免：file + 命中所在行的片段 + 为什么可以留（没有理由的豁免＝没豁免）。
const ALLOW = [
  {
    file: 'publish-pipeline/platforms/csdn.v4.js',
    contains: 'API_KEY',
    why: 'CSDN 自家前端公开的应用级网关 key/secret（x-ca-key），对所有客户端公开、非账户凭据；'
      + '签名只用于调用其公开 API。同键对也在 research/wechatsync/csdn.ts 里，属同一性质。',
  },
  {
    file: 'publish-pipeline/platforms/csdn.v4.js',
    contains: 'API_SECRET',
    why: '同上（应用级公开密钥，非账户凭据）。',
  },
  {
    file: 'publish-pipeline/research/wechatsync/csdn.ts',
    contains: 'API_KEY',
    why: '上游研究用副本，同一对公开应用级密钥。',
  },
  {
    file: 'publish-pipeline/research/wechatsync/csdn.ts',
    contains: 'API_SECRET',
    why: '同上。',
  },
  {
    file: '工具脚本/opencode-package/deploy/set-opencode-keys.ps1',
    contains: 'ALIBABA_TOKEN_PLAN_API_KEY',
    why: '这一行是把**环境变量名**赋给变量（$TokenPlanVar = \'ALIBABA_TOKEN_PLAN_API_KEY\'），不是凭据值；'
      + 'key-assign 规则把「名字是长字符串」当成了值。真值由用户在新机上自己 setx 设置，脚本不落任何密钥。',
  },
  {
    file: 'publish-pipeline/opencode-client-config/skills/qianwen-audio-tts/scripts/qianwen_lib.py',
    contains: '_TOKEN_PLAN_',
    why: '阿里云 Token Plan 官方公开服务地址（opencode models.dev 目录内置端点，见 AGENTS.md 外部机口径条），'
      + '是 URL 常量、不含任何账户密钥；1111 用户确认为公开值。',
  },
  {
    file: 'publish-pipeline/opencode-client-config/skills/qianwen-image-generation/scripts/qianwen_lib.py',
    contains: '_TOKEN_PLAN_',
    why: '同上（同一份 qianwen_lib 的官方端点常量）。',
  },
  {
    file: 'publish-pipeline/opencode-client-config/skills/qianwen-video-generation/scripts/qianwen_lib.py',
    contains: '_TOKEN_PLAN_',
    why: '同上（同一份 qianwen_lib 的官方端点常量）。',
  },
  {
    file: 'publish-pipeline/opencode-client-config/skills/qianwen-vision/scripts/qianwen_lib.py',
    contains: '_TOKEN_PLAN_',
    why: '同上（同一份 qianwen_lib 的官方端点常量）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/content-assets.test.ts',
    contains: 'content-assets-test-password',
    why: 'PGlite 内存库测试夹具：测试自建用户后立即断言鉴权，值不连任何真实服务，也非生产默认口令（1126 逐条核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/content-assets.test.ts',
    contains: 'must-not-persist',
    why: '测试断言「私钥内容不得持久化」用的假 PEM，正文就是 must-not-persist，不是任何真实私钥（1126 核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/database.test.ts',
    contains: 'phase2-admin-password',
    why: 'PGlite 内存库测试夹具：测试自建用户后立即断言鉴权，值不连任何真实服务，也非生产默认口令（1126 逐条核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/database.test.ts',
    contains: 'phase2-viewer-password',
    why: 'PGlite 内存库测试夹具：测试自建用户后立即断言鉴权，值不连任何真实服务，也非生产默认口令（1126 逐条核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/helpers.ts',
    contains: 'admin-password-123',
    why: 'PGlite 内存库测试夹具：测试自建用户后立即断言鉴权，值不连任何真实服务，也非生产默认口令（1126 逐条核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/helpers.ts',
    contains: 'viewer-password-123',
    why: 'PGlite 内存库测试夹具：测试自建用户后立即断言鉴权，值不连任何真实服务，也非生产默认口令（1126 逐条核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/member-access.test.ts',
    contains: 'member-access-admin-password',
    why: 'PGlite 内存库测试夹具：测试自建用户后立即断言鉴权，值不连任何真实服务，也非生产默认口令（1126 逐条核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/member-access.test.ts',
    contains: 'member-a-private-password',
    why: 'PGlite 内存库测试夹具：测试自建用户后立即断言鉴权，值不连任何真实服务，也非生产默认口令（1126 逐条核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/member-access.test.ts',
    contains: 'member-b-private-password',
    why: 'PGlite 内存库测试夹具：测试自建用户后立即断言鉴权，值不连任何真实服务，也非生产默认口令（1126 逐条核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/member-access.test.ts',
    contains: 'wrong-current-password',
    why: 'PGlite 内存库测试夹具：测试自建用户后立即断言鉴权，值不连任何真实服务，也非生产默认口令（1126 逐条核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/member-access.test.ts',
    contains: 'self-admin-password',
    why: 'PGlite 内存库测试夹具：测试自建用户后立即断言鉴权，值不连任何真实服务，也非生产默认口令（1126 逐条核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/worker-control.test.ts',
    contains: 'test-enrollment-token-a',
    why: '测试自己申请的一次性注册凭证，用来断言「注册不可重放、服务端只存哈希」，不连生产（1126 核对）。',
  },
  {
    file: 'publish-pipeline/hub/api/test/worker-control.test.ts',
    contains: 'test-enrollment-token-c',
    why: '测试自己申请的一次性注册凭证，用来断言「注册不可重放、服务端只存哈希」，不连生产（1126 核对）。',
  },
  {
    // 1130：hub API 测试套件整目录的夹具值（19 处）。这些测试用 createDatabaseUser / control.enroll
    // 造临时账号，密码与 token 都是源码里写死的假值（`*-test-password`、`*-enroll-token`、
    // `member-password`、「同事/无关同事」这类中文显示名），跑在本地测试库里、不连任何真实账号。
    // 逐条抄 19 条 ALLOW 只会让这份清单越来越像抄本，所以按目录+夹具标记豁免：
    //   · 文件必须匹配 hub/api/test/*.test.ts（只看 test 目录，配置/生产代码不受影响）
    //   · 命中行必须同时含 fixture 标记（test/fixture/dummy/example/中文显示名/member/enroll/…）
    // 真凭据误写进测试文件时，只要值长得不像夹具（例如真密码没有 test 前缀、随机串），仍会被判红。
    fileRe: /^publish-pipeline\/hub\/api\/test\/[^/]+\.test\.ts$/,
    valueHint: /test|fixture|dummy|example|enroll|member|password|token|account|同事|无关/,
    why: 'hub API 测试套件的夹具账号与假密码/假注册凭证（本地测试库、不连真实账号）；'
      + '要求命中行同时含 fixture 标记，避免把真凭据写进测试文件也一并放过（1130 逐条核对 19 处）。',
  },
  {
    file: 'publish-pipeline/scripts/test-auth-cancel.js',
    contains: 'sessionCookie',
    why: '测试夹具：sessionCookie 值是占位名 UserToken，用来断言取消授权后的状态回滚，不连真实平台（1202 核对）。',
  },
  {
    file: 'publish-pipeline/scripts/test-session-expiry.js',
    contains: 'sessionCookie',
    why: '测试夹具：sessionCookie 值是平台 Cookie 名（sessionid/BDUSS/SESSDATA 等）或假状态种子，用来断言到期估算，不连真实平台（1202 核对）。',
  },
];

function trackedFiles() {
  const out = execSync('git ls-files', { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split(/\r?\n/).filter(Boolean).filter(inScope).filter((rel) => {
    // 1208：`git mv` 归档的旧路径在「pathspec 限定提交」的临时索引里仍然列着，
    // 但文件已从工作树消失——它不是本次提交的新内容，扫不到不算没验。
    // 只跳 ENOENT；权限不足等其它错误留给 scanOne 按 unreadable fail-closed。
    try { fs.accessSync(path.join(ROOT, rel)); return true; }
    catch (e) { return !(e && e.code === 'ENOENT'); }
  });
}

function scanLine(file, line, no) {
  const hits = [];
  // 「值其实是**指向库外凭据文件的路径**」不算凭据本身——wb_poll_inbox.ps1 那批 $TokenFile =
  // 'D:\wbops\channel-token.txt' 正是把 token 留在仓外的正确姿势，判它红会逼人把路径改成硬编码真值。
  const PATH_LIKE = /["']\s*[A-Za-z]:[\\/]|["'][^"']*\.(txt|json|csv|ps1|py|js|cjs|mjs|md|log|xml|ya?ml)["']/i;
  for (const r of RULES) {
    // 1202：JSON 里的 Authorization / sessionCookie / Cookie 头交给 jsonFindings 按结构判，
    // 避免 pretty-printed JSON 键值分行时漏判，也避免同一命中在行扫描里重复报。
    if (/\.json$/i.test(file) && ['authorization', 'session-cookie', 'cookie-header'].includes(r.id)) continue;
    // 1102 F1：路径豁免只该管「值本身是路径」那一段，不该把同一行别处的路径当整行免死牌
    // （旧实现 PATH_LIKE 命中整行就 continue：`$TokenFile='D:\x.txt'; const API_KEY='<真值>'` 整行放过）。
    // 所以逐命中判断，而不是逐行——一条规则在一行里出现多次时，各自看各自的片段。
    const re = new RegExp(r.re.source, r.re.flags.includes('g') ? r.re.flags : r.re.flags + 'g');
    let m;
    while ((m = re.exec(line)) !== null) {
      if (!m[0]) { re.lastIndex++; continue; }                    // 零宽命中的防死循环护栏
      const frag = line.slice(Math.max(0, m.index - 2), m.index + m[0].length + 2);
      if (PATH_LIKE.test(frag)) continue;                          // 这一段是路径 → 只放过这一段
      hits.push({ id: r.id, no, snippet: line.trim().slice(0, 90) });
      break;                                                       // 同一条规则同一行只报一次
    }
  }
  return hits;
}
function allowed(file, line) {
  return ALLOW.some((a) => {
    if (a.file && a.file !== file) return false;
    if (a.fileRe) {
      // 目录级豁免：文件必须匹配，且**引号里的值**必须带 fixture 标记（1130 新增）。
      // ⚠ 标记只对引号内的值判，不对整行判：整行里 `PASSWORD`/`TOKEN` 这类**键名**天然含这些词，
      // 拿整行判＝真密码 `const PASSWORD = 'REDACTED'` 也会被放过（自测「能红」用例就该抓到它）。
      if (!a.fileRe.test(file)) return false;
      if (a.valueHint) {
        const values = (line.match(/'[^']{6,}'|"[^"]{6,}"/g) || []).join(' ');
        if (!a.valueHint.test(values)) return false;
      }
      return !a.contains || line.includes(a.contains);
    }
    return line.includes(a.contains);
  });
}

// 1202：JSON 结构判定（Authorization / sessionCookie / Cookie 值数组）。
// 只认「敏感键名 + 像真值的字符串」；Bearer {ENV}、纯大写下划线环境变量名、空值都算占位。
function jsonFindings(obj) {
  const hits = [];
  const isPlaceholder = (v) => {
    const t = String(v || '').trim();
    if (!t) return true;
    if (/^[{$<]/.test(t)) return true;                 // {ENV} / ${ENV} / <token>
    if (/^(process\.env|env:)/i.test(t)) return true;
    if (/^[A-Z][A-Z0-9_]*$/.test(t)) return true;       // ENV_VAR_NAME
    return false;
  };
  const walk = (o, p) => {
    if (Array.isArray(o)) { o.forEach((v, i) => walk(v, `${p}[${i}]`)); return; }
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      const np = p ? `${p}.${k}` : k;
      if (/^authorization$/i.test(k) && typeof v === 'string') {
        const t = v.replace(/^Bearer\s+/i, '').trim();
        if (!isPlaceholder(t) && t.length >= 16) hits.push({ id: 'authorization', no: 0, path: np, snippet: `Authorization 字面值（长度 ${t.length}）` });
      }
      if (/^(sessionCookie|session_cookie)$/i.test(k) && typeof v === 'string' && !isPlaceholder(v) && v.length >= 8) {
        hits.push({ id: 'session-cookie', no: 0, path: np, snippet: `sessionCookie 字面值（长度 ${v.length}）` });
      }
      if (/^(cookies|cookieJar)$/i.test(k) && Array.isArray(v)) {
        const jar = v.filter((x) => x && typeof x === 'object' && typeof x.value === 'string' && x.value.trim().length >= 8);
        if (jar.length) hits.push({ id: 'cookie-jar', no: 0, path: np, snippet: `${jar.length} 个 cookie 值（含 value 字段）` });
      }
      walk(v, np);
    }
  };
  walk(obj, '');
  return hits;
}

// 1214：progress.json 只该存断点状态与可复核标识，不得再出现公众号后台 token / 编辑页动作。
// 该文件已从 git 跟踪移除并 ignore；本检查守的是「有人用 git add -f 又把它塞回来」这条路。
function progressFindings(rel, text) {
  if (String(rel).replace(/\\/g, '/') !== 'publish-pipeline/progress.json') return [];
  const m = String(text).match(/appmsg_edit|[?&]token=\d+/i);
  if (!m) return [];
  return [{ id: 'wechat-progress-token', no: 0, snippet: 'progress.json 含 ' + m[0] + '（公众号 token/编辑页查询串不得入库）' }];
}

function scanOne(rel, findings) {
  let text;
  try { text = fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
  catch (e) {
    // 1102 F1：读不动＝这一件**什么都没验**。旧实现只打一行 [error] 就 return false，报告照样
    // OK / exit 0（文件被删、权限不足、路径写错都长这样）。计为问题，fail-closed。
    findings.push({ file: rel, no: 0, id: 'unreadable', snippet: String((e && (e.code || e.message)) || e).slice(0, 90) });
    return true;
  }
  let any = false;
  for (const h of progressFindings(rel, text)) { findings.push({ file: rel, ...h }); any = true; }
  text.split(/\r?\n/).forEach((line, i) => {
    if (!/\S/.test(line)) return;
    if (allowed(rel, line)) return;
    for (const h of scanLine(rel, line, i + 1)) { findings.push({ file: rel, ...h }); any = true; }
  });
  if (/\.json$/i.test(rel)) {
    try {
      for (const h of jsonFindings(JSON.parse(text))) { findings.push({ file: rel, ...h }); any = true; }
    } catch (e) {
      // 非严格 JSON：行扫描已覆盖普通键值；解析失败不额外放过文本命中。
    }
  }
  return any;
}

function report(findings, scanned) {
  console.log('扫描文件 ' + scanned + ' 个（代码/配置口径，规则 ' + RULES.length + ' 条，豁免 ' + ALLOW.length + ' 条）');
  if (findings.length) {
    for (const x of findings) console.log('  [命中] ' + x.file + (x.no ? ':' + x.no : '') + ' (' + x.id + ')  ' + x.snippet);
    console.log('FAIL：' + findings.length + ' 处疑似真凭据入库——挪进 config/环境变量，或确属公开值再往 ALLOW 加一条并写明为什么');
    return 1;
  }
  console.log('OK：未发现未豁免的凭据形状命中（豁免清单会随代码演进过期，加之前先确认它今天仍是公开值）');
  return 0;
}

function runScan() {
  // --scan-file <路径…>：按同一套判据扫指定文件（提交前自查用；也是本门禁的端到端红证入口——
  //   不必为了证明「它能红」去动共享 git 索引，并行会话会互相踩）
  const si = process.argv.indexOf('--scan-file');
  if (si >= 0) {
    const targets = process.argv.slice(si + 1).filter((a) => !a.startsWith('-'));
    if (!targets.length) { console.error('[error] --scan-file 后面要给路径'); return 2; }
    const findings = [];
    for (const t of targets) scanOne(t, findings);
    return report(findings, targets.length);
  }
  let files;
  try { files = trackedFiles(); }
  catch (e) { console.error('[error] git ls-files 跑不动（非 git 仓库？）——本次什么都没验: ' + e.message.slice(0, 80)); return 2; }
  const findings = [];
  let scanned = 0;
  for (const f of files) {
    if (!inScope(f)) continue;
    if (f.split('\\').join('/') === SELF_REL) continue;      // 见上面 SELF_REL 的注释
    scanned++;
    scanOne(f, findings);
  }
  return report(findings, scanned);
}

// 正反双向自测：每条规则都要能红，且「公开的假值/占位符」不许误红
const FIXTURES = [
  { name: 'key-assign 能红', want: true, line: "const API_KEY = 'REDACTED';" },
  { name: 'token 能红', want: true, line: 'ACCESS_TOKEN: "zzzz1111yyyy2222xxxx3333"' },
  { name: 'cookie 值能红', want: true, line: 'const cookie = "uid=123456; user_token=9f8e7d6c5b4a3210fedcba9876543210abcde";' },
  { name: '已知前缀能红', want: true, line: 'key: REDACTED' },
  { name: '私钥块能红', want: true, line: 'REDACTED_PRIVATE_KEY' },
  { name: '环境变量占位不误红', want: false, line: 'const key = process.env.GEO_IMAGE_KEY;' },
  { name: '短示例值不误红', want: false, line: '{"apiKey": "REDACTED"}' },
  { name: '文档里的键名不误红', want: false, line: '// api_key 字段放在 config.json 顶层，值由运维现场填' },
  { name: '库外凭据文件路径不误红', want: false, line: "[string]$TokenFile = 'D:\\wbops\\channel-token.txt'," },
  // 1102 F1：路径豁免只该管「值本身是路径」，不该把**同一行别处**的路径当成整行免死牌。
  // 旧实现 PATH_LIKE 命中整行就 continue：`$TokenFile='D:\x.txt'; const API_KEY='<真值>'` 整行放过。
  { name: '同一行另有路径、但凭据值是真值 → 仍要红', want: true,
    line: "const TokenFile = 'D:\\wbops\\channel-token.txt'; const API_KEY = 'REDACTED';" },
  { name: 'CRLF 行尾的真凭据不因路径豁免漏判', want: true,
    line: "const f = 'D:\\wbops\\token.txt'; ACCESS_TOKEN: \"zzzz1111yyyy2222xxxx3333\"  " },
  // 1202：Authorization / sessionCookie / Cookie 头三条新规则。
  { name: 'Authorization 字面值能红', want: true,
    line: 'const h = { Authorization: "REDACTED" };' },
  { name: 'Authorization 占位不误红', want: false,
    line: 'const h = { Authorization: "Bearer {ENHANCED_SEARCH_API_KEY}" };' },
  { name: 'sessionCookie 字面值能红', want: true,
    line: '{"sessionCookie":"abcdef123456"}' },
  { name: 'Cookie 头字面值能红', want: true,
    line: 'const h = { Cookie: "REDACTED" };' },
];

/** 1130 新增：目录级豁免（fileRe + valueHint）必须既能放过夹具、又能抓住真值。 */
const EXEMPT_CASES = [
  { name: 'hub 测试夹具的假密码被豁免', file: 'publish-pipeline/hub/api/test/x.test.ts',
    line: "const PASSWORD = 'REDACTED';", want: false },
  { name: 'hub 测试夹具的假注册凭证被豁免', file: 'publish-pipeline/hub/api/test/x.test.ts',
    line: "const enrolled = await control.enroll({ token: 'REDACTED' });", want: false },
  { name: 'hub 测试文件里的真凭据仍要红（键名不算 fixture 标记）', file: 'publish-pipeline/hub/api/test/x.test.ts',
    line: "const PASSWORD = 'REDACTED';", want: true },
  { name: '非测试目录不享受目录级豁免', file: 'publish-pipeline/hub/api/prod.js',
    line: "const PASSWORD = 'REDACTED';", want: true },
];

/** 1202：JSON 结构判定（Authorization / sessionCookie / Cookie 值数组）的正反用例。 */
const JSON_CASES = [
  { name: 'JSON cookie 值数组能红', want: true, obj: { cookies: [{ name: 'sid', value: 'abcdef123456' }] } },
  { name: 'JSON Cookie 名表不误红', want: false, obj: { cookies: ['sessionid', 'sid_tt'] } },
  { name: 'JSON Authorization 占位不误红', want: false, obj: { headers: { Authorization: 'Bearer {ENHANCED_SEARCH_API_KEY}' } } },
  { name: 'JSON Authorization 字面值能红', want: true, obj: { headers: { Authorization: 'REDACTED' } } },
  { name: 'JSON sessionCookie 字面值能红', want: true, obj: { sessionCookie: 'abcdef123456' } },
];

/** 1102 F1：扫描面判定单独可测——`.env` 是凭据最常见的落点，旧 EXT_RE 根本不扫它。 */
const SCOPE_CASES = [
  { name: '.env 在射程内', file: '.env', want: true },
  { name: '子目录里的 .env 在射程内', file: 'publish-pipeline/.env', want: true },
  { name: '.env.local 在射程内', file: 'publish-pipeline/.env.local', want: true },
  { name: '普通源码在射程内', file: 'a/b.js', want: true },
  { name: '日志/产物不在射程内', file: '临时文件/x.log', want: false },
];

function selfTest() {
  let bad = 0;
  for (const f of FIXTURES) {
    // 跑 scanLine（含路径豁免过滤），而不是直接套正则——否则测的是「正则能红」，不是「门禁能红」
    const hit = scanLine('fixture.js', f.line, 1).length > 0;
    const okHit = hit === f.want;
    console.log((okHit ? '  ✅ ' : '  ❌ ') + f.name + '（实际命中=' + hit + '）');
    if (!okHit) bad++;
  }
  for (const c of SCOPE_CASES) {
    const got = inScope(c.file);
    console.log(((got === c.want) ? '  ✅ ' : '  ❌ ') + c.name + '（实际在射程=' + got + '）');
    if (got !== c.want) bad++;
  }
  for (const e of EXEMPT_CASES) {
    // allowed() 直接判「这条命中会不会被豁免」——want=true 表示**不该**被豁免（仍要红）
    const exempt = allowed(e.file, e.line);
    const okNow = exempt === !e.want;
    console.log((okNow ? '  ✅ ' : '  ❌ ') + e.name + '（实际豁免=' + exempt + '）');
    if (!okNow) bad++;
  }
  for (const c of JSON_CASES) {
    const got = jsonFindings(c.obj).length > 0;
    const okNow = got === c.want;
    console.log((okNow ? '  ✅ ' : '  ❌ ') + c.name + '（实际命中=' + got + '）');
    if (!okNow) bad++;
  }
  // 1214：progress.json 的公众号 token / appmsg_edit 形状要能红，且只对 progress.json 生效。
  {
    const badText = '{"url":"https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit&appmsgid=1&token=REDACTED"}';
    const goodText = '{"url":"https://mp.weixin.qq.com/cgi-bin/appmsg?appmsgid=1"}';
    const hit = progressFindings('publish-pipeline/progress.json', badText).length === 1;
    const safe = progressFindings('publish-pipeline/progress.json', goodText).length === 0;
    const scoped = progressFindings('publish-pipeline/other.json', badText).length === 0;
    console.log(((hit && safe && scoped) ? '  ✅ ' : '  ❌ ') + 'progress.json 的 token/appmsg_edit 能红且只限该文件');
    if (!(hit && safe && scoped)) bad++;
  }
  // 读不动的文件必须计为 problem：旧实现只打 [error] 就 return false，报告仍是 OK / exit 0，
  // 于是「文件被删/权限不足/编码坏」＝门禁什么都没验却全绿。
  {
    const fs2 = [];
    const had = scanOne('__definitely_missing__/x.js', fs2);
    const okErr = had === true && fs2.length === 1 && fs2[0].id === 'unreadable';
    console.log((okErr ? '  ✅ ' : '  ❌ ') + '读不动的文件计为问题（不是静默跳过）');
    if (!okErr) bad++;
  }
  const totalCases = FIXTURES.length + SCOPE_CASES.length + EXEMPT_CASES.length + JSON_CASES.length + 2;
  console.log(bad ? '自测 ' + bad + ' 例不符预期——判据本身不可信' : '自测 ' + totalCases + '/' + totalCases + ' 通过');
  return bad ? 1 : 0;
}

if (process.argv.includes('--selftest')) process.exit(selfTest());
process.exit(runScan());
