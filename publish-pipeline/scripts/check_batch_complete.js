// check_batch_complete.js -- batch completion gate for the OpenCode guard runner.
// Exit codes: 0 = every item done in progress.json; 2 = incomplete; 3 = batch file missing / bad args.
// Usage: node check_batch_complete.js --batch ld-280928-sq-full.json --enterprise 示例企业D [--platform shunqi]
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..'); // self-derived workspace root (M0 rule)
const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };

const batch = flag('--batch');
const ent = flag('--enterprise');
const pf = flag('--platform') || 'shunqi';
if (!batch || !ent) {
  console.log('usage: --batch <file under input/> --enterprise <name> [--platform shunqi] [--mark-wrap | --check-wrap]');
  process.exit(3);
}

// Wrap sentinel: publishing all-done is NOT enough -- steps 6/7 (link table + record)
// are session-level work. The session marks it at taskbook step 8; the guard only goes
// quiet when BOTH gates pass, otherwise it re-kicks a resume session that skips 1-5.
const wrapMarker = path.join(root, '临时文件', 'wrap_' + batch + '.done');
if (argv.includes('--mark-wrap')) {
  fs.mkdirSync(path.dirname(wrapMarker), { recursive: true });
  fs.writeFileSync(wrapMarker, new Date().toISOString() + '\n');
  console.log('WRAP-MARKED ' + wrapMarker);
  process.exit(0);
}
if (argv.includes('--check-wrap')) {
  const ok = fs.existsSync(wrapMarker);
  console.log(ok ? 'WRAP-OK' : 'WRAP-MISSING');
  process.exit(ok ? 0 : 2);
}

const bp = path.join(root, 'publish-pipeline', 'input', batch);
if (!fs.existsSync(bp)) { console.log('NO-BATCH ' + batch); process.exit(3); }

const raw = JSON.parse(fs.readFileSync(bp, 'utf8'));
const items = Array.isArray(raw) ? raw : (raw.items || []);
const pp = path.join(root, 'publish-pipeline', 'progress.json');
const pj = fs.existsSync(pp) ? JSON.parse(fs.readFileSync(pp, 'utf8')) : {};

let done = 0;
const others = {};
for (const it of items) {
  const v = pj[`${ent}:${it.id}:${pf}`];
  const s = (v && v.status) || 'missing';
  if (s === 'done') done++; else others[s] = (others[s] || 0) + 1;
}
console.log(`${done}/${items.length} done others=${JSON.stringify(others)}`);
process.exit(items.length > 0 && done === items.length ? 0 : 2);
