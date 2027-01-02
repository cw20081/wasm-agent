// The fixture must synchronize with production's writer, not hide failed I/O.
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {snapshotDebugOpfs,debugRows,waitForDebugSnapshot,assertDebugSnapshotStable}=require('../debug-opfs-snapshot.cjs');
const notFound=()=>Object.assign(Error('missing'),{name:'NotFoundError'});
function harness({missingDirectory=false,missingFile=false,readFailure=false,size=42}={}){
  const calls=[];
  const directory={async *entries(){yield ['events-0.jsonl',{async getFile(){
    if(missingFile)throw notFound();
    return {size,lastModified:123,text:async()=>{if(readFailure)throw notFound();return '{"schema":"wasm-agent.debug.1"}\n';}};
  }}];}};
  const root={async getDirectoryHandle(name){calls.push(name);if(missingDirectory)throw notFound();return name==='.wasm-agent-debug'?directory:root;}};
  const navigator={storage:{getDirectory:async()=>root},locks:{request:async(name,options,work)=>{
    calls.push(name);assert(options.signal instanceof AbortSignal);return work();}}};
  const read=vm.runInNewContext('('+snapshotDebugOpfs.toString()+')',{navigator,AbortSignal,Error});
  return {read,calls};
}
test('snapshot uses the writer lock and captures bytes, time and contents',async()=>{
  const {read,calls}=harness();const rows=await read();
  assert.deepEqual(calls,['wasm-agent/debug-log','wasm-agent','workspace','.wasm-agent-debug']);
  assert.deepEqual(JSON.parse(JSON.stringify(rows)),[{name:'events-0.jsonl',size:42,mtime:123,text:'{"schema":"wasm-agent.debug.1"}\n'}]);
});
test('only initially missing directory is optional, never a failed file read',async()=>{
  const absent=harness({missingDirectory:true});assert.equal((await absent.read({allowMissing:true})).length,0);
  await assert.rejects(absent.read(),{name:'NotFoundError'});
  await assert.rejects(harness({missingFile:true}).read({allowMissing:true}),{name:'NotFoundError'});
  await assert.rejects(harness({readFailure:true}).read({allowMissing:true}),{name:'NotFoundError'});
  await assert.rejects(harness({size:65537}).read(),/exceeded 64 KiB/);
  assert.throws(()=>debugRows([{text:'not-json'}]),SyntaxError);
});
test('positive wait uses actual predicate and never ignores I/O errors',async()=>{
  const expected=[{text:'{"status":"completed"}\n'}];let reads=0;
  const page={evaluate:async()=>++reads===1?[]:expected,waitForTimeout:async()=>{}};
  const files=await waitForDebugSnapshot(page,x=>debugRows(x).some(r=>r.status==='completed'));
  assert.equal(reads,2);assert.deepEqual(files,expected);
  await assert.rejects(waitForDebugSnapshot({evaluate:async()=>{throw notFound();}},()=>false),{name:'NotFoundError'});
  const observedOptions=[];
  const vanished={evaluate:async(_fn,options)=>{observedOptions.push(options.allowMissing);if(observedOptions.length===1)return [{text:'{\"status\":\"started\"}\n'}];throw notFound();},waitForTimeout:async()=>{}};
  await assert.rejects(waitForDebugSnapshot(vanished,()=>false,{allowMissing:true}),{name:'NotFoundError'});
  assert.deepEqual(observedOptions,[true,false]);
});
test('disabled logging stability rejects a transient changed snapshot',async()=>{
  const baseline=[{name:'events-0.jsonl',text:'old',mtime:1}];let reads=0;
  const page={evaluate:async()=>++reads===1?baseline:[{...baseline[0],mtime:2}],waitForTimeout:async()=>{}};
  await assert.rejects(assertDebugSnapshotStable(page,baseline,{duration:1000}));assert.equal(reads,2);
});
