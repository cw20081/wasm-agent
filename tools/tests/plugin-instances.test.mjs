import test from 'node:test';
import assert from 'node:assert/strict';
import {createPluginInstances,instanceKey,pluginScope} from '../../app/src-web/plugin-instances.mjs';
import {createPluginCalls} from '../../app/src-web/plugin-calls.mjs';
import {forgetBinaryState,runBinary} from '../../app/src-web/plugin-binary.js';

const a='s-'+'a'.repeat(32),b='s-'+'b'.repeat(32),p={id:'counter',revision:'r1'};
const signal=()=>new AbortController().signal;
const latch=()=>Promise.withResolvers();

test('host scope is an opaque job ID; never accept a task label, plugin argument, or empty scope',()=>{
  assert.equal(pluginScope(),null);
  assert.equal(pluginScope(a),a);
  for(const bad of [null,'','coder','main',{},['s-'],{childSession:a}])assert.throws(()=>pluginScope(bad));
  assert.equal(instanceKey(p.revision,null),p.revision);
  assert.notEqual(instanceKey(p.revision,a),instanceKey(p.revision,b));
});

test('subagent reuses its own live guest, not sibling/parent; disposal and capacity fail closed',()=>{
  const disposed=[], registry=createPluginInstances({limit:2,dispose:vm=>disposed.push(vm.key)});
  const x=registry.get(p,a);x.storage={counter:'2'};
  assert.equal(registry.get(p,a),x);
  const y=registry.get(p,b);
  assert.notEqual(x,y);assert.equal(y.storage,undefined);
  assert.throws(()=>registry.get({...p,revision:'r2'},a),/busy/);
  registry.remove(vm=>vm.scope===a);
  assert.deepEqual(disposed,[x.key]);assert.equal(registry.get(p,b),y);
  const r2=registry.get({...p,revision:'r2'},a);
  assert.equal(r2.storage,undefined);assert.notEqual(r2.key,x.key);
  assert.throws(()=>registry.get({...p,workspaceManifest:true,sandbox:false},b),/sandbox/);
  assert.throws(()=>registry.get({...p,builtin:true},a));
});

test('two children overlap on same plugin; same-child operations serialize; ending A leaves B running',async()=>{
  const calls=createPluginCalls(),enteredA=latch(),enteredB=latch(),finishB=latch();
  const order=[];
  const A=calls.run(p,false,signal(),async s=>{enteredA.resolve();await new Promise(done=>s.addEventListener('abort',done,{once:true}));},a);
  await enteredA.promise;
  const B=calls.run(p,false,signal(),async()=>{order.push('b1');enteredB.resolve();await finishB.promise;order.push('b2');return 2;},b);
  const queuedA=calls.run(p,false,signal(),()=>assert.fail('ended child executed'),a);
  const queuedB=calls.run(p,false,signal(),()=>{order.push('b3');return 3;},b);
  const results=Promise.allSettled([A,queuedA,B,queuedB]);
  await enteredB.promise;
  calls.cancel(undefined,a);
  finishB.resolve();
  assert.deepEqual((await results).map(x=>x.reason?.message??x.value),['ui.tools.cancelled','ui.tools.cancelled',2,3]);
  assert.deepEqual(order,['b1','b2','b3']);
});

// Exercise the production host's variable handoff to each fresh binary worker.
// The fixture worker increments the incoming variable and sends the host a new
// snapshot; the test does not pretend to be an Extism guest integration test.
test('actual Extism host handoff keeps two child variable snapshots and foreground variables separate',async()=>{
  const oldWorker=globalThis.Worker,oldDoc=globalThis.document;
  globalThis.document={baseURI:'https://test.invalid/'};
  globalThis.Worker=class { postMessage({id,variables}){const n=(variables?.count??0)+1;queueMicrotask(()=>this.onmessage({data:{id,result:n,variables:{count:n}}}));} terminate(){} };
  const pkg={...p,interface:{profile:'extism'},limits:{timeoutMs:2000}};
  const invoke=scope=>runBinary(pkg,new ArrayBuffer(0),{},signal(),instanceKey(pkg.revision,scope));
  try{
    assert.deepEqual(await Promise.all([invoke(a),invoke(b),invoke(null)]),[1,1,1]);
    assert.equal(await invoke(b),2);assert.equal(await invoke(a),2);
    forgetBinaryState(instanceKey(p.revision,a));
    assert.equal(await invoke(a),1);assert.equal(await invoke(b),3);assert.equal(await invoke(null),2);
  } finally{
    for(const id of [a,b,null])forgetBinaryState(instanceKey(p.revision,id));
    if(oldWorker===undefined)delete globalThis.Worker;else globalThis.Worker=oldWorker;
    if(oldDoc===undefined)delete globalThis.document;else globalThis.document=oldDoc;
  }
});
