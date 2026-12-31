import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { EnginePool, parseConfig, inferenceError } from '../../examples/local-llm/runtime.js';
import { createHandler } from '../../examples/local-llm/app.js';
const p=(id,more={})=>({id,modelPath:'/workspace/models/'+id+'.gguf',...more});
const req=(fn,path,obj,signal)=>fn({method:obj?'POST':'GET',url:'http://local'+path,signal,
  body:obj?new TextEncoder().encode(JSON.stringify(obj)):undefined});
const wait=()=>new Promise(r=>setImmediate(r));
const gate=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const message=model=>({model,messages:[{role:'user',content:'hi'}]});
test('one model-free manifest pins every executable',()=>{
  const dir=new URL('../../examples/local-llm/',import.meta.url);
  const m=JSON.parse(fs.readFileSync(new URL('manifest.json',dir)));
  const item=m.tools[0].outputSchema.properties.models.items;
  const pool=new EnginePool({models:[p('x')]});assert.deepEqual(Object.keys(pool.status().models[0]).sort(),Object.keys(item.properties).sort());pool.dispose();
  assert.equal(m.workspaceReadOnlyFiles,true);assert.deepEqual(m.workspaceLaunchDefaults.models,[]);
  for(const a of m.workspaceAssets){
    assert.ok(!a.path.endsWith('.gguf'));assert.match(a.sha256,/^[a-f0-9]{64}$/);
    if(!a.url.startsWith('https:'))assert.equal(crypto.createHash('sha256').update(fs.readFileSync(new URL(a.path,dir))).digest('hex'),a.sha256);
  }
});
test('profiles specify supported modes and exact workspace paths',()=>{
  for(const bad of [p('x',{modelPath:'https://elsewhere/a.gguf'}),p('x',{modelPath:'/workspace/../x.gguf'}),p('x',{modelPath:'/workspace/a.onnx'}),
    p('x',{mode:'ASR'}),p('x',{nParallel:0}),p('x',{nParallel:2,mode:'decision'}),p('')])assert.throws(()=>parseConfig({models:[bad]}));
  assert.throws(()=>parseConfig({models:[p('x'),p('x')]}));
  assert.equal(parseConfig({models:[p('x',{n_parallel:2})]}).models.get('x').nParallel,2);
  assert.throws(()=>parseConfig({models:[p('x',{nParallel:2,n_parallel:4})]}));
  assert.throws(()=>parseConfig({models:[p('x',{parallel:2})]}));
  assert.equal(parseConfig({models:[p('decision-in-name')]}).models.values().next().value.mode,'chat');
});
test('list and validate before loading; native/simulated decisions and embedding routed by exact id',async()=>{
  const loads=[];
  const {pool,handle}=createHandler({models:[p('a'),p('b',{mode:'decision'}),p('e',{mode:'embedding'})]},async m=>{
    loads.push(m.id);
    return {createChatCompletion:async()=>({choices:[{message:{content:'{"answer":"blue"}'}}]}),createSystemOne:async()=>({answers:{color:{choice:'blue'}}}),
      createEmbedding:async()=>({data:[{embedding:[0.5]}]}),exit(){}};
  });
  assert.deepEqual((await(await req(handle,'/v1/models')).json()).data.map(x=>x.id),['a','b','e']);
  for(const [path,obj,code] of [['/v1/chat/completions',message('no'),404],['/v1/chat/completions',message(null),400],
    ['/v1/chat/completions',message('b'),400],['/v1/embeddings',{model:'a',input:'hi'},400],['/v1/chat/completions',{model:'a'},400],['/nope',{},404]])
    assert.equal((await req(handle,path,obj)).status,code);
  assert.deepEqual(loads,[]);assert.equal((await(await req(handle,'/v1/chat/completions',message('a'))).json()).model,'a');
  const d={state:'blue',questions:{color:{type:'choice',criteria:{red:'red',blue:'blue'},instructions:'color?'}}};
  for(const [id,native] of [['b',true],['a',false]]){
    const x=await(await req(handle,'/systemone',{...d,model:id})).json();
    assert.equal(x.model,id);assert.equal(x.native,native);assert.equal(x.answers.color.choice,'blue');
  }
  const e=await(await req(handle,'/v1/embeddings',{model:'e',input:'hi'})).json();assert.deepEqual(e.data[0].embedding,[0.5]);assert.equal(e.model,'e');pool.dispose();
});
test('same model slots, FIFO overflow, distinct engines concurrently',async()=>{
  const loads=[],started=[],g=[gate(),gate(),gate(),gate()];
  const pool=new EnginePool({models:[p('a',{nParallel:2}),p('b')]},async m=>{loads.push(m.id);return {id:m.id,exit(){}};});
  const runs=['a','a','a','b'].map((id,i)=>pool.run(pool.profile(id),null,async w=>{assert.equal(w.id,id);started.push(i);await g[i].promise;return i;}));
  await wait();assert.deepEqual(loads,['a','b']);assert.deepEqual(started,[0,1,3]);g[1].resolve();await wait();assert.deepEqual(started,[0,1,3,2]);
  g.forEach(x=>x.resolve());assert.deepEqual(await Promise.all(runs),[0,1,2,3]);pool.dispose();
});
test('no active evictions, queued abort affects only that request, next worker waits for exit',async()=>{
  const log=[],hold=gate(),closing=gate(),pool=new EnginePool({models:[p('a'),p('b')],maxResidentModels:1},async m=>{
    log.push('load '+m.id);return {exit:async()=>{log.push('exit '+m.id);await closing.promise;}};});
  const a=pool.run(pool.profile('a'),null,()=>hold.promise);const ac=new AbortController();
  const canceled=pool.run(pool.profile('a'),ac.signal,()=>assert.fail('unexpected run'));ac.abort();await assert.rejects(canceled);
  const b=pool.run(pool.profile('b'),null,()=>42);await wait();assert.deepEqual(log,['load a']);
  hold.resolve();await a;await wait();assert.deepEqual(log,['load a','exit a']);closing.resolve();assert.equal(await b,42);pool.dispose();
});
test('stream cancellation keeps sibling queued until producer has truly exited',async()=>{
  const finish=gate(),seen=[];
  const {pool,handle}=createHandler({models:[p('a')]},async()=>({async createChatCompletion(opts){seen.push(opts);
    if(!opts.stream)return {choices:[{message:{content:'peer'}}]};opts.onData({choices:[{delta:{content:'first'}}]});await finish.promise;},exit(){}}));
  const r=await req(handle,'/v1/chat/completions',{...message('a'),stream:true});
  const peer=req(handle,'/v1/chat/completions',message('a')),reader=r.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value),/"model":"a"/);await reader.cancel();await wait();
  assert.equal(seen[0].abortSignal.aborted,true);assert.equal(seen.length,1);finish.resolve();
  assert.equal((await(await peer).json()).choices[0].message.content,'peer');pool.dispose();
});
test('model load failure allows retry, no fallback',async()=>{
  let attempts=0;const pool=new EnginePool({models:[p('a')]},async()=>{if(!attempts++)throw Error('missing file');return {exit(){}};});
  await assert.rejects(pool.run(pool.profile('a'),null,()=>0),/missing file/);assert.equal(await pool.run(pool.profile('a'),null,()=>1),1);pool.dispose();
});

test('permission, memory and mode errors preserve the diagnosis',()=>{
  assert.equal(inferenceError(Error('Workspace file not approved for this plugin launch')).status,403);
  assert.equal(inferenceError(Error('This model is not a decision model')).code,'not-decision');
  assert.equal(inferenceError(Error('out of memory')).code,'out-of-memory');
});

test('a stream of requests for one hot model cannot starve an earlier cold model',async()=>{
  const pool=new EnginePool({models:[p('hot',{nParallel:2}),p('cold')],maxResidentModels:1},async()=>({exit(){}}));
  const gateA=gate(),gateB=gate(),log=[];
  const run=(id,step,g)=>pool.run(pool.profile(id),null,async()=>{log.push(step);if(g)await g.promise;});
  const jobs=[run('hot',1,gateA),run('hot',2,gateB),run('cold',3),run('hot',4)];
  await wait();gateA.resolve();await wait();assert.deepEqual(log,[1,2]);gateB.resolve();await Promise.all(jobs);
  assert.deepEqual(log,[1,2,3,4]);pool.dispose();
});
test('a queued aborted caller never gets inference; an idle worker exits',async()=>{
  const loading=gate(),ac=new AbortController();let exited=0;
  const pool=new EnginePool({models:[p('a')],idleSeconds:1},async()=>{await loading.promise;return {exit(){exited++;}};});
  const run=pool.run(pool.profile('a'),ac.signal,()=>assert.fail());ac.abort();await assert.rejects(run);loading.resolve();
  await new Promise(r=>setTimeout(r,1100));assert.equal(exited,1);assert.equal(pool.status().models[0].state,'unloaded');pool.dispose();
});

test('disposing a runtime aborts its admitted producers as well as queued jobs',async()=>{
  const started=gate(),exited=gate();const pool=new EnginePool({models:[p('a')]},async()=>({exit:()=>exited.resolve()}));
  const running=pool.run(pool.profile('a'),null,async (_,signal)=>{started.resolve();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));signal.throwIfAborted();});
  const queued=pool.run(pool.profile('a'),null,()=>assert.fail('must not start'));
  await started.promise;pool.dispose();await Promise.all([assert.rejects(running),assert.rejects(queued)]);await exited.promise;
});

test('missing workspace grant uses the actual sandbox port denial, never generic 500',()=>{
  const err=inferenceError(Error('Workspace file unavailable. Approve it in plugin Launch settings.'));
  assert.equal(err.status,403);assert.equal(err.code,'file-not-approved');
});
