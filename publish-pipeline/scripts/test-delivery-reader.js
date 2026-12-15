'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { createReader } = require('../lib/delivery-reader');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-reader-'));
const workerFile = path.join(dir, 'worker.cjs');
fs.writeFileSync(workerFile, `const {parentPort}=require('worker_threads'); let calls=0;
parentPort.on('message',({id,options})=>{
  if(options.crash) process.exit(5);
  if(options.delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,options.delay);
  if(options.error) return parentPort.postMessage({id,error:'fixture source unavailable'});
  parentPort.postMessage({id,report:{date:options.date,generatedAt:new Date().toISOString(),sourceErrors:options.sourceError?['fixture source error']:[],calls:++calls}});
});`);
const readers = [];
let server, pass = 0;
const check = (name, fn) => { fn(); pass++; console.log('PASS ' + name); };
const make = options => { const reader = createReader({workerFile,...options}); readers.push(reader); return reader; };
(async () => {
  const reader = make({cacheMs:10000});
  const options = {date:'2026-11-06',delay:500,sourceError:true};
  const first = reader.read(options);
  const duplicate = reader.read(options);
  check('identical in-flight requests coalesced', () => assert.equal(first,duplicate));
  server = http.createServer(async (req,res) => {
    if (req.url === '/health') {res.end('ok');return;}
    try {res.end(JSON.stringify(await reader.read(options)));}
    catch(error) {res.writeHead(500);res.end(error.message);}
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+server.address().port;
  let complete=false;
  const slow=fetch(url+'/delivery').then(r=>r.json()).then(data=>{complete=true;return data;});
  const health=await fetch(url+'/health').then(r=>r.text());
  check('slow synchronous collection does not block HTTP health',()=>{assert.equal(health,'ok');assert.equal(complete,false);});
  const report=await first;
  await slow;
  const cached=await reader.read(options);
  check('cached snapshot preserves source errors and generation time',()=>{
    assert.equal(cached.snapshot.cached,true);
    assert.deepEqual(cached.sourceErrors,['fixture source error']);
    assert.equal(cached.generatedAt,report.generatedAt);assert.equal(cached.calls,1);
    assert.equal(cached.snapshot.revision,report.snapshot.revision);
  });
  const other=await reader.read({date:'2026-11-05'});
  check('date cache keys are isolated',()=>assert.equal(other.date,'2026-11-05'));
  await assert.rejects(reader.read({date:'2026-11-04',error:true}),/unavailable/);pass++;console.log('PASS source exception is never a green empty snapshot');
  const transient=make({cacheMs:0});
  const a=await transient.read({date:'2026-11-06'}), b=await transient.read({date:'2026-11-06'});
  check('expired cache refreshes instead of hiding newer evidence',()=>assert.equal(b.calls,a.calls+1));
  const bounded=make({maxEntries:1});
  const work=bounded.read({delay:300});
  await assert.rejects(bounded.read({date:'overflow'}),/queue full/);pass++;console.log('PASS queue bound rejects overload');await work;
  const timed=make({timeoutMs:50});
  await assert.rejects(timed.read({delay:1000}),/timed out/);pass++;console.log('PASS blocked worker has bounded lifetime');
  const crash=make({});
  await assert.rejects(crash.read({crash:true}),/exited/);
  const recovered=await crash.read({date:'2026-11-06'});
  check('worker crash fails request, next read can recover',()=>assert.equal(recovered.date,'2026-11-06'));
  await reader.close();
  await assert.rejects(reader.read({}),/closed/);pass++;console.log('PASS shutdown rejects new reads');
  const real = createReader(); readers.push(real);
  const actual = await real.read({root:dir,date:'2026-11-06',sources:{
    localBatches:[],progress:{},feedEvents:[],weekEvents:[],geoManifests:[],orders:[],dailyLog:[],docs:[],
    website:{geo:null,official:null},mediaTotals:{},onboarding:{rows:[],errors:[]},client:[],sourceErrors:['fixture-only'],
  }});
  check('real worker loads ledger and preserves injected evidence',()=>{
    assert.equal(actual.totals.customers,0); assert.deepEqual(actual.sourceErrors,['fixture-only']);
    assert.equal(actual.date,'2026-11-06'); assert(actual.snapshot.revision);
  });
  const service=fs.readFileSync(path.join(__dirname,'../auth-manager/server.js'),'utf8');
  check('production route awaits worker reader and closes it with service',()=>{
    // 1112：/api/delivery 的过滤参数改名 entFilter（不再遮蔽外层当前企业 ent），源码断言跟着改。
    assert(service.includes('await deliveryReader.read({ date, ent: entFilter })'));
    assert(service.includes("server.on('close', () => { void deliveryReader.close();"));
    assert(service.includes("feedStreamer.close(); });"));
  });
  console.log(`delivery-reader: ${pass}/${pass} passed; isolated workers and HTTP`);
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  await Promise.all(readers.map(reader=>reader.close()));
  fs.rmSync(dir,{recursive:true,force:true});
});
