'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const tool = path.join(__dirname, 'wb_cmd.ps1');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-status-'));
const share = path.join(temp, 'share');
const returns = path.join(temp, 'return');
const inbox = path.join(share, 'inbox', 'fixture');
const out = path.join(returns, 'fixture', 'inbox-out');
const owned = new Set();
let pass = 0;
fs.mkdirSync(inbox, {recursive:true}); fs.mkdirSync(out, {recursive:true});
const baseArgs = ['-NoProfile','-ExecutionPolicy','Bypass','-File',tool,'-Machine','fixture','-ShareRoot',share,'-ReturnRoot',returns];
const base = [...baseArgs,'-Action','status','-Json'];
function receipt(id, extra = {}) {
  fs.writeFileSync(path.join(out,id+'.json'), JSON.stringify({id,lane:'system',exit:0,started:'2026-11-06T01:00:00Z',finished:'2026-11-06T01:00:02Z',stdout:'FULL_LOG_DO_NOT_RETURN'.repeat(1000),stderr:'',...extra}));
}
function run(args) {
  const r = spawnSync('powershell.exe', [...baseArgs,...args], {encoding:'utf8',timeout:20000,windowsHide:true});
  assert.ifError(r.error);
  return {code:r.status,raw:r.stdout,stderr:r.stderr,data:r.stdout.trim().startsWith('{') ? JSON.parse(r.stdout) : null};
}
function query(args) { return run(['-Action','status','-Json',...args]); }
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function queuedCount() { return fs.readdirSync(inbox).filter(f=>f.startsWith('cmd-') && f.endsWith('.json')).length; }
function waitForQueuedId(tag, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = fs.readdirSync(inbox).find(f=>f.startsWith('cmd-') && f.endsWith('-' + tag + '.json'));
    if (hit) return hit.slice(0, -5);
    sleepSync(100);
  }
  throw new Error('queued file not found for tag ' + tag);
}
function check(name, fn) { fn(); pass++; console.log('PASS ' + name); }
(async () => {
  receipt('cmd-good');
  fs.writeFileSync(path.join(inbox,'cmd-unrelated.json'),'{broken');
  check('selected ID ignores unrelated corrupt queue and full output', () => {
    const r=query(['-Ids','cmd-good']); assert.equal(r.code,0,r.stderr);
    assert.equal(r.data.items[0].state,'ok'); assert.equal(r.data.items[0].ms,2000);
    assert.equal(r.data.items[0].receipt,path.join(out,'cmd-good.json'));
    assert(!r.raw.includes('FULL_LOG_DO_NOT_RETURN')); assert(r.raw.length<1200);
  });
  check('a pre-lane receipt is terminal, an explicit other-lane receipt is not', () => {
    // ExampleD carries 82 receipts from before the lane split; they parse fine but declare no
    // lane. Treating that as 'unreadable' made an idle lane report pending=84 forever.
    receipt('cmd-prelane', { lane: undefined });
    receipt('cmd-foreign', { lane: 'user' });
    const legacy = query(['-Ids', 'cmd-prelane']);
    assert.equal(legacy.code, 0, legacy.stderr);
    assert.equal(legacy.data.items[0].state, 'ok', JSON.stringify(legacy.data.items[0]));
    assert.equal(legacy.data.unfinished, 0);
    const foreign = query(['-Ids', 'cmd-foreign']);
    assert.equal(foreign.data.items[0].state, 'unreadable');
    assert.match(foreign.data.items[0].detail, /another lane/);
    assert.equal(foreign.data.unfinished, 1);
  });
  check('receipt remains queryable after original command cleanup', () => {
    assert.equal(fs.existsSync(path.join(inbox,'cmd-good.json')),false);
    assert.equal(query(['-Ids','cmd-good']).data.items[0].terminal,true);
  });
  receipt('cmd-uncertain',{uncertain:true,exit:4,stderr:'side effect may have happened'});
  receipt('cmd-failed',{exit:7,stderr:'fixture failure'});
  receipt('cmd-timeout',{timedOut:true,exit:1});
  check('uncertain, failure and timeout remain distinct terminal outcomes', () => {
    const r=query(['-Ids','cmd-uncertain,cmd-failed,cmd-timeout','-WaitSec','2']);
    assert.equal(r.code,0,r.stderr);
    assert.deepEqual(r.data.items.map(x=>x.state),['uncertain','failed','timeout']);
    assert.equal(r.data.unfinished,0);
  });
  check('errors-only retains query counts', () => {
    const r=query(['-Ids','cmd-good,cmd-failed','-ErrorsOnly']);
    assert.equal(r.data.queried,2); assert.equal(r.data.problems,1);
    assert.deepEqual(r.data.items.map(x=>x.id),['cmd-failed']);
  });
  check('unknown ID does not masquerade as success', () => {
    const r=query(['-Ids','cmd-unknown']); assert.equal(r.data.items[0].state,'unknown');
    assert.equal(r.data.items[0].terminal,false);
  });
  fs.writeFileSync(path.join(inbox,'cmd-wait.json'),JSON.stringify({id:'cmd-wait',cmd:'never executed by test'}));
  check('deadline returns unfinished once without resubmission', () => {
    const r=query(['-Ids','cmd-wait','-WaitSec','1']);
    assert.equal(r.code,1); assert.equal(r.data.waitExpired,true); assert.equal(r.data.unfinished,1);
    assert.equal(r.raw.trim().split('\n').length,1);
    assert.equal(fs.existsSync(path.join(inbox,'manifest.txt')),false);
  });
  const child=spawn('powershell.exe',[...base,'-Ids','cmd-wait','-WaitSec','10'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  owned.add(child);
  let stdout='',stderr='';
  child.stdout.on('data',b=>{stdout+=b;}); child.stderr.on('data',b=>{stderr+=b;});
  const timer=setTimeout(()=>receipt('cmd-wait'),2000);
  const stop=setTimeout(()=>child.kill(),15000);
  const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
  clearTimeout(timer);clearTimeout(stop);owned.delete(child);
  check('new receipt wakes local wait and emits one terminal JSON', () => {
    assert.equal(code,0,stderr); assert.equal(stdout.trim().split('\n').length,1);
    assert.equal(JSON.parse(stdout).items[0].state,'ok');
  });
  receipt('cmd-mismatch',{id:'cmd-someone-else'});
  check('mismatched receipt identity fails closed', () => {
    const r=query(['-Ids','cmd-mismatch']);assert.equal(r.code,2);assert.equal(r.data.items[0].state,'unreadable');
  });
  check('corrupt selected command fails closed', () => {
    const r=query(['-Ids','cmd-unrelated']); assert.equal(r.code,2); assert.equal(r.data.items[0].terminal,false);
  });
  check('path traversal is rejected before reading', () => assert.notEqual(query(['-Ids','../outside']).code,0));
  check('wait without explicit IDs rejected', () => assert.notEqual(query(['-WaitSec','1']).code,0));

  // --- 1106: structured ops + cursors + submit-and-wait -------------------
  check('structured op catalogue is queryable without queueing', () => {
    const before = queuedCount();
    const r = run(['-Action','ops','-Json']); assert.equal(r.code,0,r.stderr);
    const names = r.data.ops.map(o=>o.name);
    for (const name of ['whoami','task-state','task-start','tasks','svc-health','disk']) assert(names.includes(name), name);
    assert.deepEqual(r.data.ops.find(o=>o.name==='task-state').args, ['name']);
    assert.equal(queuedCount(), before);
  });
  check('unknown op fails closed before any queue write', () => {
    const before = queuedCount();
    const r = run(['-Action','run','-Op','reboot','-Json']);
    assert.notEqual(r.code,0); assert.equal(queuedCount(), before);
  });
  check('missing required op argument fails closed', () => {
    const before = queuedCount();
    const r = run(['-Action','run','-Op','task-state','-Json']);
    assert.notEqual(r.code,0); assert.equal(queuedCount(), before);
  });
  check('invalid op argument value fails closed', () => {
    const before = queuedCount();
    const r = run(['-Action','run','-Op','task-state','-OpArgs','name=bad name','-Json']);
    assert.notEqual(r.code,0); assert.equal(queuedCount(), before);
  });
  check('raw command and structured op cannot mix', () => {
    assert.notEqual(run(['-Action','new','-Op','whoami']).code,0);
    assert.notEqual(run(['-Action','run','-Cmd','whoami']).code,0);
  });
  check('cursor is status-only', () => {
    assert.notEqual(run(['-Action','new','-Cmd','whoami','-Since','s1-00000000']).code,0);
  });
  let queuedId = '';
  check('structured op queues one validated command with attribution', () => {
    const r = run(['-Action','run','-Op','whoami','-Json','-Tag','opstest']);
    assert.equal(r.code,0,r.stderr); assert.equal(r.data.items[0].state,'awaiting-result');
    queuedId = r.data.id;
    const record = JSON.parse(fs.readFileSync(path.join(inbox,queuedId+'.json'),'utf8').replace(/^\uFEFF/,''));
    assert.equal(record.op,'whoami'); assert.equal(record.lane,'system'); assert.equal(record.timeoutSec,60);
    assert(record.cmd.includes('WindowsIdentity'));
    assert.equal(fs.existsSync(path.join(out,queuedId+'.json')),false);
  });
  check('every structured op emits syntactically valid PowerShell', () => {
    const cases = [
      ['whoami', []],
      ['task-state', ['-OpArgs', 'name=PublishCenter-InboxPoller']],
      ['task-start', ['-OpArgs', 'name=PublishCenter-InboxPoller']],
      ['tasks', ['-OpArgs', 'prefix=PublishCenter-']],
      ['svc-health', ['-OpArgs', 'port=9876']],
      ['disk', ['-OpArgs', 'drive=C']],
    ];
    for (const [op, extra] of cases) {
      const r = run(['-Action','run','-Op',op,'-Json','-Tag','parse-'+op,...extra]);
      assert.equal(r.code,0, op + ': ' + (r.stderr || r.raw));
      const record = JSON.parse(fs.readFileSync(path.join(inbox,r.data.id+'.json'),'utf8').replace(/^\uFEFF/,''));
      fs.writeFileSync(path.join(temp,'op-'+op+'.ps1'), record.cmd, 'utf8');
    }
    const dir = temp.replace(/'/g, "''");
    const script = `$bad=0; Get-ChildItem -LiteralPath '${dir}' -Filter 'op-*.ps1' | ForEach-Object { $t=$null; $e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$t,[ref]$e); if ($e.Count) { Write-Output ($_.Name + ': ' + $e[0].Message); $bad++ } }; if ($bad) { exit 1 } else { Write-Output 'OPS-PARSE-OK' }`;
    const parsed = spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{encoding:'utf8',timeout:30000,windowsHide:true});
    assert.equal(parsed.status,0, String(parsed.stdout) + String(parsed.stderr));
    assert.match(String(parsed.stdout),/OPS-PARSE-OK/);
  });
  const waitChild = spawn('powershell.exe',[...baseArgs,'-Action','run','-Op','whoami','-Json','-WaitSec','15','-Tag','waitrun'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  owned.add(waitChild);
  let waitOut='', waitErr='';
  waitChild.stdout.on('data',b=>{waitOut+=b;}); waitChild.stderr.on('data',b=>{waitErr+=b;});
  const waitId = waitForQueuedId('waitrun');
  setTimeout(()=>receipt(waitId,{stdout:'[op] whoami ok'}),1500);
  const waitCode = await new Promise((resolve,reject)=>{waitChild.once('error',reject);waitChild.once('exit',resolve);});
  owned.delete(waitChild);
  check('submit-and-wait emits exactly one terminal JSON', () => {
    assert.equal(waitCode,0,waitErr); assert.equal(waitOut.trim().split('\n').length,1);
    const d = JSON.parse(waitOut);
    assert.equal(d.id, waitId); assert.equal(d.items[0].state,'ok'); assert.equal(d.waitExpired,false);
  });
  check('expired submit-and-wait leaves the command queued', () => {
    const r = run(['-Action','run','-Op','whoami','-Json','-WaitSec','1','-Tag','expire']);
    assert.equal(r.code,1); assert.equal(r.data.waitExpired,true); assert.equal(r.data.unfinished,1);
    assert(fs.existsSync(path.join(inbox,r.data.id+'.json')));
  });
  receipt('cmd-cursor-a'); receipt('cmd-cursor-b');
  let firstCursor = '';
  check('status emits a cursor and reports unchanged=0', () => {
    const r = query(['-Ids','cmd-cursor-a,cmd-cursor-b']);
    assert.equal(r.code,0,r.stderr); assert.match(r.data.cursor,/^s\d{1,19}-[0-9a-f]{8}$/);
    assert.equal(r.data.unchanged,0); assert.equal(r.data.items.length,2);
    firstCursor = r.data.cursor;
  });
  let secondCursor = '';
  check('since returns only rows whose evidence changed', () => {
    const file = path.join(out,'cmd-cursor-b.json');
    const future = new Date(Date.now() + 4000);
    fs.utimesSync(file, future, future);
    const r = query(['-Ids','cmd-cursor-a,cmd-cursor-b','-Since',firstCursor]);
    assert.equal(r.code,0,r.stderr);
    assert.deepEqual(r.data.items.map(x=>x.id),['cmd-cursor-b']);
    assert.equal(r.data.unchanged,1); assert.equal(r.data.queried,2);
    secondCursor = r.data.cursor;
    assert.notEqual(secondCursor, firstCursor);
  });
  check('unchanged rows stay hidden while counts stay complete', () => {
    const r = query(['-Ids','cmd-cursor-a,cmd-cursor-b','-Since',secondCursor]);
    assert.equal(r.code,0,r.stderr); assert.equal(r.data.items.length,0);
    assert.equal(r.data.unchanged,2); assert.equal(r.data.queried,2);
    assert.equal(r.data.cursor, secondCursor);
  });
  check('cursor from another machine fails closed', () => {
    const r = spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',tool,'-Machine','other','-ShareRoot',share,'-ReturnRoot',returns,'-Action','status','-Json','-Since',secondCursor],{encoding:'utf8',timeout:20000,windowsHide:true});
    assert.equal(r.status,2,r.stderr);
    assert.match(JSON.parse(r.stdout).error,/another machine or lane/);
  });
  check('since with a non-status action is rejected', () => assert.notEqual(run(['-Action','clean','-Done','-Since',secondCursor]).code,0));
  console.log(`wb-status: ${pass}/${pass} passed; TEMP only; no command executed`);
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  for(const child of owned)child.kill();
  fs.rmSync(temp,{recursive:true,force:true});
});
