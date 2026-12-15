#!/usr/bin/env node
// auth_cookie_probe.js -- dump the LIVE cookies of a running publishing instance (CDP) for one URL.
//
// WHY (1026 evidence): for QR/cookie-login platforms (weixin, sohu) `session-expiry.refresh`
//   can report status=unauthorized even while the instance is demonstrably logged in
//   (page shows the account, cookies present). index.js gates publishing on that registry
//   field, so the batch silently skips those items as `needs-login`. The ground truth is the
//   instance's own cookie jar -> read it here, then (only if the evidence is there) call
//   auth_registry_fix.js to correct the registry and re-run the batch.
//
// USAGE
//   node publish-pipeline/scripts/auth_cookie_probe.js --port 9537 --url https://mp.weixin.qq.com \
//        --need slave_sid,slave_user,bizuin,data_bizuin,data_ticket
//   node publish-pipeline/scripts/auth_cookie_probe.js --port 9536 --url https://mp.sohu.com
//
// OUTPUT (exit 0 = probe ran, 1 = connect/read failed)
//   COOKIE-COUNT=<n>
//   NAMES=<comma list>
//   HAVE=<names from --need that are present>
//   VERDICT=<OK|MISSING>          OK = every --need name present (or --need omitted)
//
// Ports come from the engine's per-enterprise offset table; find the live one with
// `open-platform.js <enterprise> <platform>` output ("=== [platform] :<port> ===").
// ASCII-only source (PS 5.1 / GBK trap on the customer box).
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return dflt;
}

(async () => {
  const port = arg('port');
  const url = arg('url');
  if (!port || !url) {
    console.error('usage: auth_cookie_probe.js --port <cdpPort> --url <https://...> [--need a,b,c]');
    process.exit(2);
  }
  const need = String(arg('need', '')).split(',').map((s) => s.trim()).filter(Boolean);
  const { chromium } = require(path.join(ROOT, 'publish-pipeline', 'node_modules', 'playwright'));
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  try {
    const ctx = browser.contexts()[0];
    const cookies = await ctx.cookies(url);
    const names = cookies.map((c) => c.name).sort();
    console.log('COOKIE-COUNT=' + cookies.length);
    console.log('NAMES=' + names.join(','));
    const have = need.filter((n) => names.indexOf(n) >= 0);
    console.log('HAVE=' + have.join(','));
    console.log('VERDICT=' + (!need.length || have.length === need.length ? 'OK' : 'MISSING'));
  } finally {
    await browser.close().catch(() => {});
  }
})().catch((e) => {
  console.error('ERR ' + (e && e.message ? e.message : e));
  process.exit(1);
});
