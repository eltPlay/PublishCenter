const fs = require('fs');
const path = require('path');
const f = path.join(__dirname, '..', 'progress.json');
fs.writeFileSync(f, JSON.stringify({}, null, 2));
console.log('✅ progress.json 已重置为空对象');