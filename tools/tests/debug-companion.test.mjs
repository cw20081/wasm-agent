import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs/promises';
import {MessageChannel} from 'node:worker_threads';
import {createDebugLog} from '../../app/src-web/debug-log.mjs';

const host=await fs.readFile(new URL('../../app/js/chatgpt-plan.js',import.meta.url),'utf8');
const bundle=await fs.readFile(new URL('../../userscript/wasm-agent.user.js',import.meta.url),'utf8');

function workspace() {
  let text='';
  const root={
    getDirectoryHandle:async()=>root,
    getFileHandle:async(name,{create}={})=>{
      if(name!=='events-0.jsonl'||!create&&!text)throw new DOMException('missing','NotFoundError');
      return {getFile:async()=>Object.assign(new Blob([text]),{lastModified:1}),createWritable:async({keepExistingData})=>{
        let buf=keepExistingData?text:'';return {seek:async n=>assert.equal(n,buf.length),write:async s=>{buf+=s;},close:async()=>{text=buf;},abort:async()=>{}};
      }};
    }
  };
  return {root,rows:()=>text.trim()?text.trim().split('\n').map(JSON.parse):[]};
}
const pause=()=>new Promise(r=>setTimeout(r,100));
const lock=t=>{const original=Object.getOwnPropertyDescriptor(navigator,'locks');
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:(_,f)=>f()}});
  t.after(()=>{if(original)Object.defineProperty(navigator,'locks',original);else delete navigator.locks;});
};
test('real userscript bundle and page bridge: stages across private request ports; GM-XHR is a fixture',async t=>{
  lock(t); const dir=workspace(),log=createDebugLog();
  const listeners=[],calls=[],scope={location:new URL('http://localhost:8080/'),navigator:{language:'en'},document:{documentElement:{lang:'en'}},console,URL,MessageChannel,
    Promise,setInterval,clearInterval,setTimeout,clearTimeout,Uint8Array,TextEncoder,wasmAgentDebugBridge:log.bridge,
    addEventListener:(event,f)=>{if(event==='message')listeners.push(f);},
    postMessage:(data,origin,ports)=>{for(const f of listeners)f({source:scope,origin,data,ports});},
    GM:{xmlHttpRequest(o){calls.push(o);queueMicrotask(()=>o.onload({status:200,responseText:'{"text":"private-response"}',finalUrl:o.url}));return{abort(){}};}}};
  scope.top=scope.self=scope.window=scope;
  vm.runInNewContext(bundle,scope);vm.runInNewContext(host,scope);
  await new Promise(resolve=>setImmediate(resolve));
  const call=async()=>scope.wasmAgentPlan('userscript','http',JSON.stringify({route:'models',token:'private-test-token'}));
  assert.equal(JSON.parse(await call()).text,'private-response');await pause();
  assert.deepEqual(dir.rows(),[]);
  log.attach(()=>dir.root,()=>{},'trace');
  assert.equal(JSON.parse(await call()).text,'private-response');await pause();
  const rows=dir.rows().filter(r=>r.component==='userscript');
  assert.deepEqual(rows.map(r=>r.operation).filter(x=>x?.startsWith('http-')),['http-dispatch','http-response']);
  assert.equal(new Set(rows.map(r=>r.span)).size,1);
  assert.equal(new Set(rows.map(r=>r.correlation)).size,1);
  assert(!JSON.stringify(rows).match(/private|https?:\/\/|Authorization/i));
  assert.equal(calls.length,2);assert.equal(calls[1].headers.Authorization,'Bearer private-test-token');
  log.detach();
});

test('workspace switch, level changes, repeated or foreign diagnostic codes never corrupt another request',async t=>{
  lock(t);const a=workspace(),b=workspace(),log=createDebugLog();log.attach(()=>a.root,()=>{},'trace');
  const end=log.start('session','private-session',null,true);
  const req=log.bridge('extension','browser',log.capture('private-session'));req.bindIds('private-session');req('connected');
  req.step('http-response');req.step('private-stage');req.step('browser-dispatch');req.step('browser-dispatch');
  await pause();
  const rows=a.rows();const step=rows.filter(r=>r.operation==='browser-dispatch');
  assert.equal(step.length,1);assert.equal(step[0].correlation,rows.find(r=>r.operation==='turn').correlation);
  assert.equal(step[0].session,rows.find(r=>r.operation==='turn').session);
  assert(!JSON.stringify(rows).match(/private|http-response/));
  log.setLevel('info');assert.equal(req.traceEnabled(),false);
  log.detach();log.attach(()=>b.root,()=>{},'trace');assert.equal(req.traceEnabled(),false);
  req('failed');req.step('browser-dispatch');end('failed');await pause();
  assert(!b.rows().some(r=>r.component==='extension'||r.component==='session'));
  log.detach();
});

test('wire telemetry never dispatches before local grant, on old ports, or retroactively after enable',async t=>{
  const dataSent=[],notifications=[];
  const log=(source,operation)=>{const callback=status=>notifications.push(status);
    callback.step=stage=>notifications.push(stage);callback.traceEnabled=()=>true;return callback;};
  let hook,release;
  const scope={MessageChannel,clearTimeout,setTimeout,clearInterval,setInterval,location:{origin:'http://localhost:8080'},
    postMessage:(_,__,[port])=>{port.on('message',d=>{
      if(d.type==='cancel'){port.close();return;}
      if(d.type==='probe'){dataSent.push(d);port.postMessage({type:'diagnostic-v1',stage:'identity-check'});port.postMessage({type:'result',value:true});}
    });port.postMessage({type:'diagnostic-v1',stage:'before-grant'});release=()=>port.postMessage({type:'connected'});if(!hook)release();}};
  scope.window=scope;vm.runInNewContext(host,scope);
  hook=true;
  const old=scope.wasmAgentPlan('auto','probe','{}');
  scope.wasmAgentDebugBridge=log;release();await old;
  assert.deepEqual(notifications,[]);assert.equal(dataSent[0].diagnostics,undefined);
  hook=false;await assert.rejects(scope.wasmAgentPlan('auto','probe','{}',null,()=>{throw Error('revoked');}));
  assert.equal(dataSent.length,1);assert.deepEqual(notifications,['cancelled']);
  notifications.length=0;await scope.wasmAgentPlan('auto','probe','{}');
  assert.equal(dataSent[1].diagnostics,1);assert.deepEqual(notifications,['connected','identity-check','completed']);
});

test('HTTP uses the host turn handle, never a payload ID, stale workspace or ambient turn',async t=>{
  lock(t);
  const a=workspace(),b=workspace(),log=createDebugLog();
  log.attach(()=>a.root,()=>{},'trace');
  const finishA=log.start('session','private-a',null,true);
  const finishB=log.start('session','private-b',null,true);
  const x=log.capture?.('private-a'),y=log.capture?.('private-b');
  const one=log.bridge('extension','http',x),two=log.bridge('userscript','http',y);
  one.bindIds?.('private-b',null);
  two('cancelled','cancelled');one.step?.('http-response');one('completed');
  log.bridge('extension','http')('failed','error');
  log.bridge('extension','http','forged')('completed');
  log.bridge('extension','http','')('completed');
  finishB();finishA();
  await pause();
  const rows=a.rows(),turns=rows.filter(r=>r.operation==='turn'&&r.status==='started');
  for(const [index,kind] of ['extension','userscript'].entries()){
    const assigned=rows.filter(r=>r.component===kind&&r.session);
    assert(assigned.length>=2);
    assert(assigned.every(r=>r.correlation===turns[index].correlation&&r.session===turns[index].session));
  }
  assert.equal(rows.filter(r=>r.component==='extension'&&!r.session).length,2);
  assert(!JSON.stringify(rows).match(/private|forged/));
  log.attach(()=>b.root,()=>{},'trace');
  log.bridge('extension','http',x)('completed');one('failed');await pause();
  assert(!b.rows().some(r=>r.component==='extension'));
});

test('the companion capability gate forwards host context locally without adding it to the wire',async()=>{
  const proxy=await fs.readFile(new URL('../../app/js/proxy-client.js',import.meta.url),'utf8');
  const ids=[],wire=[];
  const scope={MessageChannel,clearTimeout,setTimeout,clearInterval,setInterval(){},addEventListener(){},
    location:new URL('http://localhost:8080/'),wasmAgentDebugBridge:(_kind,_op,id)=>{ids.push(id);},
    postMessage:(_,__,[port])=>{
      port.once('message',d=>{wire.push(d);port.postMessage({type:'result',value:true});port.close()});
      port.postMessage({type:'connected'});
    }};
  scope.window=scope;
  vm.runInNewContext(host,scope);vm.runInNewContext(proxy,scope);
  await scope.wasmAgentPlan('auto','http','{"route":"models"}',undefined,undefined,'opaque-test-id');
  assert.deepEqual(ids,['opaque-test-id']);
  assert.equal(wire.length,1);
  assert(!JSON.stringify(wire).includes('opaque-test-id'));
});
