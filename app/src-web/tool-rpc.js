// JSON-RPC transport for the WIT component hosted in the panel.
import {componentWorld} from '../js/wasm-tool-view.js';
const timeout = 120000;
const connects = new Map();
const connectionErrors = new Map();
const changed = 'wasm-agent-tool-channel';
const publicErrors = new Set([
  'ui.tools.invalid', 'ui.tools.invalid_result', 'ui.tools.unsupported_method',
  'ui.tools.canvas_unavailable', 'ui.tools.cancelled',
  'ui.tools.file_limit',
]);

export function awaitToolPort(pkg,signal,key=pkg.revision) {
  return new Promise((resolve,reject)=>{
    const finish = (error,port)=>{
      clearTimeout(timer);
      removeEventListener(changed,ready);
      signal.removeEventListener('abort',aborted);
      error?reject(error):resolve(port);
    };
    const aborted=()=>finish(Error('ui.tools.cancelled'));
    const ready=()=>{
      const port=connects.get(key)?.call;
      if(port)finish(null,port);
      else if(connectionErrors.has(key))finish(Error(connectionErrors.get(key)));
    };
    const timer=setTimeout(()=>finish(Error('ui.tools.timeout')),timeout);
    signal.addEventListener('abort',aborted,{once:true});
    addEventListener(changed,ready);
    if(signal.aborted)aborted();else ready();
  });
}

// Force-close support: drop the RPC port and reject in-flight calls for a
// plugin revision even if its frame component has not unmounted yet.
export function disconnectTool(revision) {
  connects.get(revision)?.disconnect();
  connectionErrors.delete(revision);
}

export function connectToolFrame({frame,pkg,key=pkg.revision,locale,onDirty,onReady,onError=()=>{},editorRequest,
  expectedOrigin=pkg.builtin || (pkg.workspaceManifest && pkg.sandbox===false) ? location.origin : 'null'}) {
  connectionErrors.delete(key);
  let port, initialized=false, negotiated=false, sequence=0;
  const waiting=new Map();
  const reply=(id,value,error)=>port?.postMessage(error?{jsonrpc:'2.0',id,error:{code:-32000,message:error}}:{jsonrpc:'2.0',id,result:value});
  const disconnect=()=>{
    if(connects.get(key)?.call===call)connects.delete(key);
    initialized=false;
    negotiated=false;
    port?.close();
    port=undefined;
    for(const deliver of waiting.values())deliver(undefined,Error('ui.tools.disconnected'));
  };
  const call=(name,args,signal)=>new Promise((resolve,reject)=>{
    if(!port || !initialized)return reject(Error('ui.tools.disconnected'));
    if(signal.aborted)return reject(Error('ui.tools.cancelled'));
    if(waiting.size)return reject(Error('ui.tools.busy'));
    const id=++sequence;
    const aborted=()=>{
      port?.postMessage({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id}});
      deliver(undefined,Error('ui.tools.cancelled'));
    };
    const deliver=(result,error)=>{
      clearTimeout(timer);
      waiting.delete(id);
      signal.removeEventListener('abort',aborted);
      error?reject(error):resolve(result);
    };
    const timer=setTimeout(()=>{
      port?.postMessage({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id}});
      deliver(undefined,Error('ui.tools.timeout'));
      disconnect();
      onReady(false);
    },timeout);
    signal.addEventListener('abort',aborted,{once:true});
    waiting.set(id,deliver);
    port.postMessage({jsonrpc:'2.0',id,method:'component/invoke',params:{name,arguments:args}});
  });
  const connect=event=>{
    if(event.source!==frame.current?.contentWindow || event.origin!==expectedOrigin ||
        event.data?.type!=='wasm-agent-component-ready-v1')return;
    if(port)return;
    const nonce = event.data.nonce;
    if ((pkg.builtin || nonce!==undefined) &&
        (typeof nonce!=='string' || !/^[a-f0-9-]{36}$/.test(nonce))) return;
    const channel=new MessageChannel();
    port=channel.port1;
    port.onmessage=async ({data})=>{
      if(data?.jsonrpc!=='2.0')return;
      const id=data.id;
      if(!data.method && Number.isSafeInteger(id)){
        const message=data.error?.message;
        const error=data.error?Error(publicErrors.has(message)?message:'ui.tools.call_failed'):null;
        waiting.get(id)?.(data.result,error);
        return;
      }
      if(data.method==='ui/initialize' && Number.isSafeInteger(id)){
        if(data.params?.protocolVersion!==componentWorld || data.params?.nonce!==nonce ||
            negotiated){reply(id,null,'ui.tools.protocol');return;}
        if(pkg.bridge==='javascript'){
          const names=data.params?.appCapabilities?.tools?.names;
          const expected=[...pkg.tools.map(tool=>tool.name),
            ...(pkg.canvas?['canvas_snapshot','canvas_click','canvas_drag','canvas_scroll','canvas_type']:[])];
          if(!Array.isArray(names) || names.length!==expected.length ||
              !expected.every(name=>names.includes(name))){
            reply(id,null,'ui.tools.protocol');
            return;
          }
        }
        negotiated=true;
        reply(id,{protocolVersion:componentWorld,hostInfo:{name:'WASM Agent',version:'1'},hostCapabilities:{},hostContext:{locale}});
      }else if(data.method==='ui/initialization_failed' && !initialized){
        const raw=data.params?.message;
        const message=typeof raw==='string' && (raw.startsWith('Plugin startup timed out; unavailable operations: ') || raw.startsWith('Plugin startup failed: '))
          ? raw.slice(0,512) : 'ui.tools.protocol';
        connectionErrors.set(key,message);
        onError(message);
        dispatchEvent(new Event(changed));
      }else if(data.method==='ui/notifications/initialized' && negotiated){
        initialized=true;
        onReady(true);
        connects.set(key,{call,disconnect});
        dispatchEvent(new Event(changed));
      }else if(initialized && pkg.builtin && data.method==='wasm-agent/editor/dirty'){
        onDirty(data.params?.dirty===true);
      }else if(initialized && pkg.builtin && data.method==='wasm-agent/editor/workspace' && Number.isSafeInteger(id)){
        try {reply(id,JSON.parse(await editorRequest(JSON.stringify(data.params))));}
        catch(error){reply(id,null,String(error.message||error));}
      }else if(Number.isSafeInteger(id))reply(id,null,'ui.tools.unsupported_method');
    };
    port.start();
    event.source.postMessage({type:'wasm-agent-component-connect-v1',nonce},expectedOrigin==='null'?'*':expectedOrigin,[channel.port2]);
  };
  addEventListener('message',connect);
  let loaded=false;
  return {
    navigation(){
      // The first load belongs to the mounted document. Any later navigation
      // revokes the grant and requires the user to remount the package.
      if(loaded){removeEventListener('message',connect);disconnect();onReady(false);}
      loaded=true;
    },
    close(){removeEventListener('message',connect);disconnect();connectionErrors.delete(key);},
  };
}
