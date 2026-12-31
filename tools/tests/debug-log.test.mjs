import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createDebugLog,appendBatch} from '../../app/src-web/debug-log.mjs';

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
function setup(t) {
  const original=Object.getOwnPropertyDescriptor(navigator,'locks');
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:(_,fn)=>fn()}});
  t.after(()=>{if(original)Object.defineProperty(navigator,'locks',original);else delete navigator.locks;});
  return createDebugLog();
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
