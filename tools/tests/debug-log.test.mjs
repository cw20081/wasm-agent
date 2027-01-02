import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createDebugLog,appendBatch,debugLog,traceSignal,inheritTraceSignal} from '../../app/src-web/debug-log.mjs';
import {createPluginCalls,runPluginRequest} from '../../app/src-web/plugin-calls.mjs';

function files() {
  const slots=new Map();
  let clock=0;
  const dir={
    async getDirectoryHandle(name){assert.equal(name,'.wasm-agent-debug');return dir;},
    async getFileHandle(name,opts){
      if(!slots.has(name)) {
        if(!opts?.create)throw new DOMException('missing','NotFoundError');
        slots.set(name,{text:'',lastModified:0});
      }
      const file=slots.get(name);
      return {
        async getFile(){return Object.assign(new Blob([file.text]),{lastModified:file.lastModified});},
        async createWritable({keepExistingData}){
          let text=keepExistingData?file.text:'';
          return {async seek(n){assert.equal(text.length,n);},async write(v){text+=v;},
            async close(){file.text=text;file.lastModified=++clock;},async abort(){}};
        },
      };
    },
  };
  return {dir,slots,rows:()=>[...slots.values()].flatMap(f=>f.text.trim().split('\n').map(JSON.parse))};
}
const wait=()=>new Promise(resolve=>setTimeout(resolve,90));
function setup(t,log=createDebugLog()) {
  const original=Object.getOwnPropertyDescriptor(navigator,'locks');
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:(_,fn)=>fn()}});
  t.after(()=>{if(original)Object.defineProperty(navigator,'locks',original);else delete navigator.locks;});
  return log;
}
test('default off, strict fields, isolated concurrent scopes, levels and disable',async t=>{
  const log=setup(t),{dir,rows}=files();
  log.event('session','started','info');
  assert.deepEqual(rows(),[]);
  log.attach(()=>dir,()=>{},'trace');
  const a=log.start('session','sensitive-session',null,true);
  const b=log.start('session','sensitive-other',null,true);
  log.frame({method:'session/update',params:{sessionId:'sensitive-other',update:{
    sessionUpdate:'tool_call',title:'read_file',rawInput:'sensitive-token'}}});
  log.frame({method:'_wasm_agent/model_route',params:{sessionId:'sensitive-session',source:'fallback',model:'sensitive-model'}});
  log.event('sensitive','started','debug');
  log.bridge('userscript','background-job')('sensitive');
  b();a('failed');
  await wait();
  const r=rows();
  assert(!JSON.stringify(r).includes('sensitive'));
  const done=r.find(x=>x.status==='completed'),error=r.find(x=>x.level==='error');
  assert.notEqual(done.session,error.session);
  assert.equal(r.find(x=>x.component==='file').correlation,done.correlation);
  assert.equal(r.find(x=>x.component==='fallback').correlation,error.correlation);
  log.setLevel('error');
  log.event('session','completed','info');
  log.event('agent','failed','error');
  await wait();
  assert.equal(rows().length,r.length+1);
  const late=log.start('tool','secret');
  log.event('tool','failed','error');
  log.detach();late('failed');
  await wait();
  assert.equal(rows().length,r.length+1);
});
test('workspace loss and quota errors never break requests, detach drops stale work',async t=>{
  const log=setup(t),failures=[];
  for (const root of [null,{getDirectoryHandle(){throw Error('sensitive');}}]){
    log.attach(()=>root,v=>failures.push(v),'debug');
    assert.equal(await log.run('agent','id',null,async()=>42),42);
    await wait();
  }
  assert.deepEqual(failures,[true,true]);
  const {dir,rows}=files();
  let release;
  log.attach(()=>new Promise(resolve=>{release=resolve;}),()=>{},'info');
  await wait();
  log.detach();
  release(dir);
  await wait();
  assert.deepEqual(rows(),[]);
});
test('bounded rotation preserves foreign workspace files',async()=>{
  const {dir,slots,rows}=files();
  for(let i=0;i<9;i++) {
    const line=JSON.stringify({schema:'wasm-agent.debug.1',i,padding:'x'.repeat(40000)})+'\n';
    await appendBatch(dir,line,()=>true);
  }
  assert.equal(slots.size,4);
  assert.deepEqual(rows().map(r=>r.i).sort(),[5,6,7,8]);
  slots.get('events-1.jsonl').text='unrelated workspace data';
  await assert.rejects(appendBatch(dir,'{"schema":"wasm-agent.debug.1", "i":1}\n',()=>true));
  assert.equal(slots.get('events-1.jsonl').text,'unrelated workspace data');
});

test('turn stop reasons, tool spans and job aliases correlate without raw provider values',async t=>{
  const log=setup(t),{dir,rows}=files();
  log.attach(()=>dir,()=>{},'trace');
  await log.run('designer','private-session',null,async()=>{
    log.event('background','started','debug','private-session','private-job-a');
    log.event('background','started','debug','private-session','private-job-b');
    for(const [toolCallId,title] of [['private-call-a','read_file'],['private-call-b','wasm_test']])
      log.frame({method:'session/update',params:{sessionId:'private-session',update:{sessionUpdate:'tool_call',toolCallId,title,rawInput:'private-input'}}});
    for(const [toolCallId,status] of [['private-call-b','completed'],['private-call-a','failed']])
      log.frame({method:'session/update',params:{sessionId:'private-session',update:{sessionUpdate:'tool_call_update',toolCallId,status,rawOutput:'private-output'}}});
    return {stopReason:'max_tokens'};
  },true);
  log.event('designer','failed','error','private-session',null,'validate','missing_manifest');
  await wait();
  const r=rows(),jobs=r.filter(x=>x.component==='background');
  assert.equal(new Set(jobs.map(x=>x.job)).size,2);
  assert.equal(new Set(jobs.map(x=>x.correlation)).size,1);
  assert(!r.some(x=>x.component==='designer'&&x.status==='completed'));
  const stopped=r.find(x=>x.component==='designer'&&x.reason==='max_tokens'&&x.status==='failed');
  assert(stopped);
  assert.equal(r.find(x=>x.reason==='missing_manifest').correlation,stopped.correlation);
  for(const kind of ['file','plugin']){
    const events=r.filter(x=>x.component===kind);
    assert.equal(events.length,2);
    assert.equal(events[0].span,events[1].span);
    assert.equal(events[0].correlation,events[1].correlation);
  }
  assert(!JSON.stringify(r).includes('private-'));
});

test('bounded queue favors important errors and reports dropped trace records',async t=>{
  const log=setup(t),{dir,rows}=files();
  log.attach(()=>dir,()=>{},'trace');
  for(let i=0;i<270;i++)log.event('route','ready','trace','test-session');
  log.event('provider','failed','error','test-session');
  await new Promise(resolve=>setTimeout(resolve,180));
  const r=rows();
  assert(r.some(x=>x.component==='provider'&&x.level==='error'));
  assert(r.some(x=>x.component==='diagnostics'&&x.reason==='dropped'&&x.count>0));
  assert(r.length<=257);
});

test('plugin diagnostics distinguish concurrent child jobs, retries and unscoped calls',async t=>{
  const {dir,rows}=files();
  const locks={request:(_name,...args)=>args.at(-1)()};
  setup(t,debugLog);
  t.after(()=>debugLog.detach());
  const a='s-'+'a'.repeat(32), b='s-'+'b'.repeat(32);
  const calls=createPluginCalls(locks);
  const run=(scope,invoke)=>runPluginRequest(scope,()=>calls.run({id:'counter',revision:'private-revision'},false,
    new AbortController().signal,invoke,scope));
  debugLog.attach(()=>dir,()=>{},'trace');
  const results=await Promise.allSettled([
    run(a,()=>{throw Error('private-error');}),
    run(b,()=>42),
  ]);
  assert.deepEqual(results.map(r=>r.status),['rejected','fulfilled']);
  await run(a,()=>1);
  await run(null,()=>2);
  await wait();
  const events=rows().filter(r=>r.component==='plugin');
  assert.equal(events.length,8);
  const [first,second,retry,manual]=events.filter(r=>r.status!=='started');
  const failed=events.find(r=>r.status==='failed');
  assert(failed.job && failed.session);
  const sibling=first===failed?second:first;
  for (const key of ['session','job']) {
    assert.equal(failed[key],retry[key]);
    assert.notEqual(failed[key],sibling[key]);
    assert(sibling[key]);
    assert.equal(manual[key],undefined);
  }
  assert.notEqual(failed.correlation,retry.correlation);
  const serialized=JSON.stringify(events);
  for (const sensitive of [a,b,'private-error','private-revision'])
    assert(!serialized.includes(sensitive));
});

test('only ACP turn outcomes supply stopReason, disabled diagnostics never inspect results',async t=>{
  const log=setup(t),{dir,rows}=files();
  const value='{"stopReason":"user_closed_dialog"}';
  let parses=0,reads=0;
  const parse=JSON.parse;
  JSON.parse=(source,...rest)=>{if(source===value)parses++;return parse(source,...rest)};
  const custom={get stopReason(){reads++;return 'cancelled'}};
  try {
    await log.run('plugin',null,null,async()=>value);
    await log.run('plugin',null,null,async()=>custom);
    log.attach(()=>dir,()=>{},'trace');
    await log.run('plugin',null,null,async()=>value);
    await log.run('plugin',null,null,async()=>custom);
    await log.run('session','a',null,async()=>({stopReason:'cancelled'}),true);
  } finally {JSON.parse=parse}
  await wait();
  assert.deepEqual({parses,reads},{parses:0,reads:0});
  assert.deepEqual(rows().filter(r=>r.component==='plugin').map(r=>r.status),['started','completed','started','completed']);
  assert(rows().some(r=>r.component==='session'&&r.status==='cancelled'));
});

test('plugin abort wins over a late successful guest result',async t=>{
  setup(t,debugLog); t.after(()=>debugLog.detach());
  const {dir,rows}=files();
  debugLog.attach(()=>dir,()=>{},'trace');
  const calls=createPluginCalls({request:(_name,_options,invoke)=>invoke()});
  const ctrl=new AbortController();
  await assert.rejects(runPluginRequest(null,()=>calls.run({id:'test',revision:'v1'},false,ctrl.signal,()=>{
    ctrl.abort();
    return {ok:true};
  })),/cancelled/);
  await wait();
  assert.deepEqual(rows().filter(r=>r.component==='plugin').map(r=>r.status),['started','cancelled']);
});


test('host scopes join exact turn and separate child and voice invocations',async t=>{
 const log=setup(t),{dir,rows}=files();
 log.attach(()=>dir,()=>{},'trace');
 const end=log.start('session','parent',null,true);
 const turn=log.capture('parent'), ctl=new AbortController(), second=new AbortController();
 const a=log.hostScope('plugin',turn,'child-a',ctl.signal);
 const b=log.hostScope('plugin',turn,'child-b',second.signal);
 const hop=inheritTraceSignal(new AbortController().signal,ctl.signal);
 log.bridge('extension','http',traceSignal(hop))('completed');
 const voice=new AbortController();
 const finish=log.hostScope('tts',undefined,null,voice.signal);
 log.bridge('userscript','http',traceSignal(voice.signal))('completed');
 a();b();finish();end();await wait();
 const result=rows();
 const parent=result.find(r=>r.operation==='turn'&&r.status==='started');
 const plugins=result.filter(r=>r.component==='plugin'&&r.status==='started');
 assert.equal(plugins.length,2);assert.notEqual(plugins[0].span,plugins[1].span);
 assert.notEqual(plugins[0].job,plugins[1].job);
 assert(plugins.every(r=>r.session===parent.session&&r.correlation===parent.correlation));
 const bridge=result.find(r=>r.component==='extension');
 assert.equal(bridge.correlation,parent.correlation);assert.equal(bridge.job,plugins[0].job);
 const tts=result.find(r=>r.component==='tts');
 assert.notEqual(tts.correlation,parent.correlation);
 assert.equal(result.find(r=>r.component==='userscript').correlation,tts.correlation);
 assert(!JSON.stringify(result).includes(turn));
});

test('browser delayed handshake cannot adopt current or replacement turn',async t=>{
 const log=setup(t),{dir,rows}=files();log.attach(()=>dir,()=>{},'trace');
 const loose=log.bridge('extension','browser');
 const old=log.start('session','one',null,true);
 const exact=log.bridge('extension','browser',log.capture('one'));
 old();const later=log.start('session','one',null,true);
 loose.bindIds('one');loose('completed');exact.bindIds('one');exact('completed');later();await wait();
 const r=rows(), turns=r.filter(x=>x.operation==='turn'&&x.status==='started');
 const end=r.filter(x=>x.component==='extension'&&x.status==='completed');
 assert(end[0].correlation!==turns[0].correlation&&end[0].correlation!==turns[1].correlation);
 assert.equal(end[1].correlation,turns[0].correlation);
});
