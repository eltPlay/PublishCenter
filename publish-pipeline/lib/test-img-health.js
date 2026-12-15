// 回归夹具（1111）：头条正文配图门禁与熔断——专治「只报提示、永不判负」的静默失效。
// 跑法：runtime\\node\\node.exe publish-pipeline\\lib\\test-img-health.js
// 每条都自带正反两向：既有「缺图必须能红」，也有「0 图稿/有成功/未达阈值不许红」，
// 全部走临时状态文件与假日期，绝不碰 publish-pipeline/out/ 里的真账。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const H = require('./img-health');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra ? '  ← ' + extra : '')); }
}

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'img-health-'));
const D = '2026-11-11';

console.log('① decide() 单篇判据');
ok('上传 0/3 ⇒ fail（缺图不许提交，这条必须能红）', H.decide({ wantImgs: 3, gotImgs: 0, domImgs: null }).level === 'fail');
ok('上传 2/3 ⇒ fail（少一张也不许提交）', H.decide({ wantImgs: 3, gotImgs: 2, domImgs: null }).level === 'fail');
ok('0 图稿 ⇒ ok（列举网那类不许被误伤）', H.decide({ wantImgs: 0, gotImgs: 0, domImgs: 0 }).level === 'ok');
ok('3/3 且前台读到 3 ⇒ ok', H.decide({ wantImgs: 3, gotImgs: 3, domImgs: 3, titleSeen: true }).level === 'ok');
ok('已提交但前台只读到 2 ⇒ warn 不 fail（对外生效只记档）',
  (() => { const r = H.decide({ wantImgs: 3, gotImgs: 3, domImgs: 2, titleSeen: true }); return r.level === 'warn'; })());
ok('标题还没渲染 ⇒ warn（审核时滞不当证据）',
  H.decide({ wantImgs: 3, gotImgs: 3, domImgs: 0, titleSeen: false }).level === 'warn');
ok('domImgs 不给 ⇒ ok（只按上传结果判）', H.decide({ wantImgs: 3, gotImgs: 3 }).level === 'ok');

console.log('② record()/isBroken() 熔断');
function fresh(ent, day) {
  const f = path.join(DIR, 'h-' + ent + '-' + day + '.json');
  return { file: f, ent, date: day };
}
{
  const c = fresh('熔断能红', D);
  H.record(Object.assign({ ok: false, code: 1050 }, c));
  H.record(Object.assign({ ok: false, code: 1050 }, c));
  ok('被拒 2 张未达阈值 ⇒ 不熔断（反向）', H.isBroken(c) === false);
  H.record(Object.assign({ ok: false, code: 1050 }, c));
  ok('当日 0 成功 + 连拒 3 张 ⇒ 熔断（这条必须能红）', H.isBroken(c) === true);
  ok('原始 code 进了账（定位用）', H.stateOf(c).codes['1050'] === 3);
}
{
  const c = fresh('有成功不停', D);
  H.record(Object.assign({ ok: false, code: 1050 }, c));
  H.record(Object.assign({ ok: false, code: 1050 }, c));
  H.record(Object.assign({ ok: false, code: 1050 }, c));
  H.record(Object.assign({ ok: true }, c));
  ok('3 拒 1 成 ⇒ 不熔断（间歇抽风照旧放行，反向）', H.isBroken(c) === false);
}
{
  const y = fresh('按日滚动', '2026-11-10');
  H.record(Object.assign({ ok: false, code: 1050 }, y));
  H.record(Object.assign({ ok: false, code: 1050 }, y));
  H.record(Object.assign({ ok: false, code: 1050 }, y));
  ok('昨天熔断 ⇒ 今天账本清零不熔断（按日期滚动）', H.isBroken(Object.assign({}, y, { date: D })) === false);
}
{
  const c = fresh('企业隔离', D);
  H.record(Object.assign({ ok: false, code: 1050 }, c));
  H.record(Object.assign({ ok: false, code: 1050 }, c));
  H.record(Object.assign({ ok: false, code: 1050 }, c));
  ok('别家企业不受本企业熔断影响（账按企业分键）', H.isBroken({ file: c.file, ent: '另一家', date: D }) === false);
}

console.log('③ 状态文件本身');
{
  const c = fresh('原子写', D);
  for (let i = 0; i < 12; i++) H.record(Object.assign({ ok: i % 2 === 0 }, c));
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(c.file, 'utf8')); } catch (e) {}
  ok('连写 12 次后仍是合法 JSON（原子替换）', !!parsed && parsed.date === D);
  ok('date 键与今天一致', parsed && parsed.date === D);
  ok('坏文件不炸发布（读侧退化成空账）',
    (() => { const bad = path.join(DIR, 'bad.json'); fs.writeFileSync(bad, '{半截', 'utf8'); return H.stateOf({ file: bad, ent: 'x', date: D }).ok === 0; })());
  ok('缺 ent 键时 record 直接不写（别拿空键造脏账）',
    (() => { const noent = path.join(DIR, 'noent.json'); H.record({ ok: false, file: noent, date: D }); return !fs.existsSync(noent); })());
}

fs.rmSync(DIR, { recursive: true, force: true });
console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
if (fail) process.exit(1);
