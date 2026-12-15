'use strict';
// test-sanitize-html.js -- 1029 A6 regression: the manual-submit HTML sanitizer must not
// pass handler attributes / javascript: URLs / entity-obfuscated schemes / form controls.
// Extracts the real function from auth-manager/server.js (requiring the server would listen).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'auth-manager', 'server.js'), 'utf8');
const start = src.indexOf('function sanitizeHtml(');
if (start < 0) { console.error('FAIL sanitizeHtml not found'); process.exit(1); }
const end = src.indexOf('\n}', start);
if (end < 0) { console.error('FAIL sanitizeHtml end not found'); process.exit(1); }
const code = src.slice(start, end + 2);
const ctx = {};
vm.createContext(ctx);
vm.runInContext(code + '\nthis.sanitizeHtml = sanitizeHtml;', ctx);
const sanitize = ctx.sanitizeHtml;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  ' + detail : '')); }
}

const cases = [
  ['<img src=x/onerror=alert(1)>', (o) => !/onerror/i.test(o) && !/alert\(1\)/.test(o)],
  ['<svg/onload=alert(1)>', (o) => !/onload/i.test(o)],
  ['<a href="java&#115;cript:alert(1)">x</a>', (o) => !/javascript:/i.test(o)],
  ['<a href="jAvAsCrIpT:alert(1)">x</a>', (o) => !/javascript:/i.test(o)],
  ['<a href="https://example.com">ok</a>', (o) => /href="https:\/\/example\.com"/.test(o)],
  ['<p style="color:red">x</p>', (o) => /style="color:red"/.test(o)],
  ['<p style="background:url(javascript:alert(1))">x</p>', (o) => !/url\(/i.test(o)],
  ['<script>alert(1)</script><p>ok</p>', (o) => !/<script/i.test(o) && /<p>ok<\/p>/.test(o)],
  ['<form action="https://evil"><input name=x></form>', (o) => !/<form|<input/i.test(o)],
];
for (const [input, pred] of cases) {
  const out = sanitize(input);
  check(JSON.stringify(input).slice(0, 60), pred(out), '=> ' + out);
}
console.log(`RESULT assertions=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
