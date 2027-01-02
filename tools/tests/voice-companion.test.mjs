import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import {MessageChannel} from 'node:worker_threads';
import {guestRequest} from '../../extension/guest-http.js';

const source=await fs.readFile(new URL('../../app/js/chatgpt-plan.js',import.meta.url),'utf8');
function fixture({kind='extension',status='native',beforeConnect,probeHook}={}) {
  const calls=[],connections=[],probes=[],traceEvents=[];
  let cancelled=0;
  const portReply=kind==='userscript'?[{done:true,bytes:[0,255,11]}]:
    [{done:false,bytes:[0,255]},{done:false,bytes:[11]},{done:true,bytes:[]}];
  const scope={Promise,Error,JSON,Uint8Array,ReadableStream,Response,Headers,MessageChannel,
    btoa,clearTimeout,clearInterval,setTimeout,setInterval,location:{origin:'https://host.invalid'},
    document:{documentElement:{lang:'en'}}};
  scope.window=scope;
  scope.wasmAgentTraceSignal=()=>'private-voice-scope';
  scope.wasmAgentDebugBridge=(kind,operation,trace)=>{traceEvents.push({kind,operation,trace});return ()=>{};};
  scope.wasmAgentCompanionAllows=()=>true;
  scope.wasmAgentProbeCompanion=async (k,fresh)=>{
    probes.push([k,fresh]);await probeHook?.();
    return {[k+'GuestHttp']:true,[k+'Status']:status};
  };
  scope.postMessage=(msg,origin,[port])=>{
    connections.push(msg);beforeConnect?.();
    port.on('message',data=>{
      if(data.type==='http'){
        calls.push(data.payload);
        port.postMessage({type:'ready',status:200,url:data.payload.url,headers:[['content-type','audio/mpeg']]});
      }else if(data.type==='pull'){port.postMessage({type:'chunk',...portReply.shift()});}
      else if(data.type==='cancel'){cancelled++;port.close();}
    });
    port.postMessage({type:'connected'});
  };
  vm.runInNewContext(source,scope);
  return {call:(req,signal,check=()=>true)=>scope.wasmAgentVoiceCompanionFetch(kind,req,signal,check),
    calls,connections,probes,traceEvents,cancelled:()=>cancelled};
}
function req(body,headers){return new Request('https://voice.invalid/recognize',{method:'POST',body,headers});}
for(const kind of ['extension','userscript']) test(kind+' binary STT + last nonempty audio chunk',async()=>{
  const f=fixture({kind}),sig=new AbortController().signal;
  const data=new FormData(),wave=Uint8Array.of(0,255,128,49);
  data.append('file',new Blob([wave],{type:'audio/wav'}),'speech.wav');data.append('model','sample');
  const res=await f.call(req(data,{authorization:'Bearer fixture'}),sig);
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())],[0,255,11]);
  assert.deepEqual(f.probes,[[kind,true]]);assert.equal(f.calls.length,1);
  assert.equal(f.connections[0].extensionId,kind==='extension'?'auto':'userscript');
  assert(f.traceEvents.some(x=>x.operation==='http'&&x.trace==='private-voice-scope'));
  assert(!JSON.stringify(f.calls).includes('private-voice-scope'));
  const payload=f.calls[0];assert.equal(payload.route,'guest-http');assert.equal(payload.registryRead,undefined);
  // Decode with the actual extension request validator, preserving FormData boundary.
  const converted=guestRequest(payload);assert.equal(converted.headers.get('authorization'),'Bearer fixture');
  const form=await new Response(converted.body,{headers:converted.headers}).formData();
  assert.equal(form.get('model'),'sample');assert.deepEqual([...new Uint8Array(await form.get('file').arrayBuffer())],[...wave]);
});
test('changed after probe/encode, before port ready: no POST',async()=>{
  let valid=true;
  const f=fixture({beforeConnect:()=>{valid=false;}});
  await assert.rejects(f.call(req('sample'),new AbortController().signal,()=>valid));
  assert.equal(f.connections.length,1);assert.equal(f.calls.length,0);
});
test('stale companion, oversize body or aborted pending probe: no POST',async()=>{
  for(const f of [fixture({status:'outdated'}),fixture()]){
    await assert.rejects(f.call(req(new Uint8Array(1024*1024+1)),new AbortController().signal));
    assert.equal(f.calls.length,0);assert.equal(f.connections.length,0);
  }
  const ctl=new AbortController();const f=fixture({probeHook:()=>ctl.abort()});
  await assert.rejects(f.call(req('text'),ctl.signal));assert.equal(f.calls.length,0);
});
