#!/usr/bin/env node
// check_static_facts.js —— 平台级静态说明里不许写「按企业/按时间变化的事实值」
//
// 为什么立（1210）：`backend-urls.js` 的 note 是**按平台**写死的，`open-platform.js --list`
// 会把同一句原样打给每一家企业。0915 在其中写了「该账号=个人号枫缪 url_token=feng-mou-49-57」，
// 到 1210 一直被当成「就是这个平台的账号信息」——我的会话据此把示例企业E的知乎当成个人号，
// 连带把「零带名」判据套错（真账号名是「东莞市示例企业E电子线缆有限公司」，/api/v4/me 现取）。
// 同一张表里顺企那条还写着示例企业A的会员 ID，别家打开也会看到别人的 ID。
//
// 判据：这些值一律**现取**（/api/v4/me、页面首行、按企业配置），静态说明只写方法不写值。
// 允许：占位符 `<url_token>`、「uid 现取」这类没有具体值的写法。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\check_static_facts.js [--selftest]
// 退出码：0=干净 1=有写死的值
const path = require('path');
const { BACKEND_URL } = require(path.join(__dirname, 'backend-urls.js'));

const RULES = [
  {
    name: '会员/账号 ID 写死',
    re: /\bID\s*[:：]\s*\d{3,}/g,
    hint: '按企业的 ID 放 references/基线文件，说明里只写「首行含企业名+ID，现取」',
  },
  {
    name: 'url_token 写死',
    re: /url_token\s*(?:=|:)?\s*`?([A-Za-z0-9][A-Za-z0-9_-]{5,})`?/g,
    hint: '各企业各一个，用 https://<平台>/api/v4/me（或后台首行）现取',
  },
  {
    name: 'uid/token/appmsgid 写死',
    re: /\b(?:uid|author_id|appmsgid|token)\s*[=:：]\s*([A-Za-z0-9_-]{6,})/g,
    hint: '落地后由 POST_OPEN 现取，别写进静态说明',
  },
];

function scanText(text) {
  const hits = [];
  for (const r of RULES) {
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(text)) !== null) {
      hits.push({ rule: r.name, got: m[0].trim(), hint: r.hint });
    }
  }
  return hits;
}

function scanTable(table) {
  const out = [];
  for (const [platform, v] of Object.entries(table || {})) {
    const text = `${v && v.url ? v.url : ''} ${v && v.note ? v.note : ''}`;
    for (const h of scanText(text)) out.push(Object.assign({ platform }, h));
  }
  return out;
}

function selftest() {
  let fails = 0;
  const t = (name, cond, extra) => {
    console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '｜' + JSON.stringify(extra)));
    if (!cond) fails++;
  };
  const clean = {
    a: { url: 'https://www.zhihu.com/creator', note: '账号名各企业不同，用 /api/v4/me 现取；主页 https://www.zhihu.com/people/<url_token>/posts' },
    b: { url: 'https://weibo.com/', note: '首页 → 自动跳本账号主页（uid 现取）' },
  };
  t('占位符与「现取」不算命中', scanTable(clean).length === 0, scanTable(clean));

  const idNote = { c: { url: 'https://cp.11467.com/home/personal/index', note: '正文含「东莞市示例企业A有限公司【ID:2564070】会员组:【黄金会员】」' } };
  t('会员 ID 写死 → 命中', scanTable(idNote).length === 1 && /ID:2564070/.test(scanTable(idNote)[0].got), scanTable(idNote));

  const tokenNote = { d: { url: 'https://www.zhihu.com/creator', note: '该账号=个人号「枫缪」url_token=feng-mou-49-57' } };
  t('url_token 写死 → 命中', scanTable(tokenNote).length >= 1 && scanTable(tokenNote).some((h) => h.rule === 'url_token 写死'), scanTable(tokenNote));

  const uidNote = { e: { url: 'https://weibo.com/', note: '本账号 uid=7712345678' } };
  t('uid 写死 → 命中', scanTable(uidNote).length >= 1, scanTable(uidNote));

  t('命中位置带平台名', scanTable(idNote)[0].platform === 'c', scanTable(idNote)[0]);
  const total = 5;
  console.log('selftest ' + (total - fails) + '/' + total);
  return fails === 0 ? 0 : 1;
}

function main() {
  if (process.argv.includes('--selftest')) return selftest();
  const hits = scanTable(BACKEND_URL);
  const platforms = Object.keys(BACKEND_URL || {}).length;
  if (!hits.length) {
    console.log('静态说明体检：' + platforms + ' 个平台，写死的事实值 0 处 ✓（判据：账号名/ID/url_token/uid 一律现取）');
    return 0;
  }
  console.log('静态说明体检：' + hits.length + ' 处写了按企业/按时间变化的值 ——');
  for (const h of hits) console.log('  [NG] ' + h.platform + '：' + h.rule + '（' + h.got + '）→ ' + h.hint);
  return 1;
}

if (require.main === module) process.exit(main());
module.exports = { scanText, scanTable };