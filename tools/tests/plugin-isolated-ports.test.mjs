import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {instanceKey} from '../../app/src-web/plugin-instances.mjs';
const rpc=await import(process.env.TOOL_RPC_MODULE?pathToFileURL(process.env.TOOL_RPC_MODULE):'../../app/src-web/tool-rpc.js');
// Actual MessageChannels, production frame RPC and mutable WebAssembly globals;
// only the DOM window references and guest init envelope are supplied here.
// No browser, agent-worker, LLM, data files or network are used by this test.
const wasm=new WebAssembly.Module(Uint8Array.from([0,97,115,109,1,0,0,0,1,5,1,96,0,1,127,3,2,1,0,6,6,1,127,1,65,0,11,7,7,1,3,105,110,99,0,0,10,13,1,11,0,35,0,65,1,106,36,0,35,0,11]));
test('three genuine WASM counters: scoped RPC resolves the owner’s frame and sibling unmount leaves both others usable',{timeout:5000},async()=>{
  const bus=new EventTarget(),saved=new Map(),frames=[];
  for(const name of ['addEventListener','removeEventListener','dispatchEvent']){
    saved.set(name,globalThis[name]);globalThis[name]=bus[name].bind(bus);
  }
  const pkg={id:'counter',revision:'11d8078e-63f9-4721-9b07-64efbadef435'};
  const mount=async key=>{
    const guest=new WebAssembly.Instance(wasm),ready=Promise.withResolvers(),nonce=crypto.randomUUID();let channel;
    const target={postMessage(_message,_origin,[port]){
      channel=port;
      port.onmessage=({data})=>{
        if(data.id===1&&!data.method)port.postMessage({jsonrpc:'2.0',method:'ui/notifications/initialized'});
        else if(data.method==='component/invoke')port.postMessage({jsonrpc:'2.0',id:data.id,result:guest.exports.inc()});
      };
      port.postMessage({jsonrpc:'2.0',id:1,method:'ui/initialize',params:{nonce,protocolVersion:'wasm-agent:ui-plugin/plugin@1.0.0'}});
    }};
    const handle=rpc.connectToolFrame({frame:{current:{contentWindow:target}},pkg,key,locale:'en',onDirty(){},onReady:x=>{if(x)ready.resolve();}});
    const ev=new Event('message');
    Object.assign(ev,{source:target,origin:'null',data:{type:'wasm-agent-component-ready-v1',nonce}});
    frames.push(()=>{handle.close();channel?.close();});
    dispatchEvent(ev);await ready.promise;
  };
  try{
    const manual=pkg.revision,a=instanceKey(pkg.revision,'s-'+'a'.repeat(32)),b=instanceKey(pkg.revision,'s-'+'b'.repeat(32));
    await mount(manual);await mount(a);await mount(b);
    const invoke=async key=>{
      const signal=AbortSignal.timeout(400);
      return (await rpc.awaitToolPort(pkg,signal,key))('increment',{},signal);
    };
    const values=[];
    for(const key of [manual,a,b,a,b,manual])values.push(await invoke(key));
    assert.deepEqual(values,[1,1,1,2,2,2]);
    frames[1]();
    assert.deepEqual([await invoke(b),await invoke(manual)],[3,3]);
  }finally{
    for(const close of frames)close();
    for(const [name,value] of saved){if(value===undefined)delete globalThis[name];else globalThis[name]=value;}
  }
});
