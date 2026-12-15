// 1128 r21 机器门：15 个旧适配器必须共享统一契约 publish(page,item,cfg,log,outDir,opts)/probe(page,log)。
// 纯 require 冒烟（不启动浏览器），证明「全平台同一契约」，新侧通用 runner 可无差别分发。
import { createRequire } from 'node:module';
import { readdirSync } from 'node:fs';
import path from 'node:path';
const localReq = createRequire(import.meta.url);
const { WS_ROOT } = localReq('../lib/wsroot.js');
// 1214：不再 require index.js——它没有 require.main 守卫，会直接执行 run()；以 package.json 为基准解析适配器。
const req = createRequire(path.join(WS_ROOT, 'publish-pipeline', 'package.json'));
let fail = 0; const ok = (c, m) => { console.log((c ? '  [OK] ' : '  [XX] ') + m); if (!c) fail++; };
const files = readdirSync(path.join(WS_ROOT, 'publish-pipeline', 'platforms')).filter(f => f.endsWith('.v4.js')).sort();
ok(files.length >= 15, `适配器数 >=15（实 ${files.length}）`);
for (const f of files) {
  const a = req('./platforms/' + f);
  ok(typeof a.publish === 'function' && typeof a.probe === 'function', `${f} 统一契约 publish/probe`);
}
console.log(fail ? `FAIL ${fail}` : 'PASS'); process.exit(fail ? 1 : 0);