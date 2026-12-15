const fs = require('fs');
const path = require('path');
const f = path.join(__dirname, '..', 'progress.json');
if (!fs.existsSync(f)) { console.log('progress.json 不存在'); process.exit(0); }
const p = JSON.parse(fs.readFileSync(f, 'utf8'));
let n = 0;
for (const k of Object.keys(p)) {
  if (p[k] && (p[k].status === 'failed' || p[k].status === 'needs-login')) { delete p[k]; n++; }
}
fs.writeFileSync(f, JSON.stringify(p, null, 2));
console.log(`✅ 清理 ${n} 条，剩余 ${Object.keys(p).length} 条`);