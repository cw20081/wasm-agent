// JSON-RPC transport for the WIT component hosted in the panel.
export const componentWorld = 'wasm-agent:ui-plugin/plugin@1.0.0';

function connectView({name,version,tools,expectedParentOrigin,component}) {
  let port, sequence=0;
  // Cancellation is cooperative. Keep the VM exclusive until the old
  // handler actually exits, including any asynchronous cleanup.
  let idle=Promise.resolve();
  const pending=new Map(), running=new Map();
  const notify=(method,params)=>port?.postMessage({jsonrpc:'2.0',method,params});
  const request=(method,params)=>new Promise((resolve,reject)=>{
    const id=++sequence;
    const timer=setTimeout(()=>{
      pending.delete(id);
      reject(Error('ui.tools.timeout'));
    },30000);
    pending.set(id,{resolve,reject,timer});
    port.postMessage({jsonrpc:'2.0',id,method,params});
  });
  const ready = new Promise((resolve,reject)=>{
    const nonce=crypto.randomUUID();
    const announce=()=>parent.postMessage({type:'wasm-agent-component-ready-v1',nonce},expectedParentOrigin || '*');
    const interval=setInterval(announce,500);
    const timer=setTimeout(()=>{
      stop();
      reject(Error('ui.editor.connection_failed'));
    },10000);
    function stop(){
      clearInterval(interval);
      clearTimeout(timer);
      removeEventListener('message',accept);
    }
    async function accept(event){
      if(event.source!==parent || (expectedParentOrigin && event.origin!==expectedParentOrigin) ||
          event.data?.type!=='wasm-agent-component-connect-v1' ||
          (event.data.nonce!==undefined && event.data.nonce!==nonce) || event.ports.length!==1)return;
      stop();
      port=event.ports[0];
      port.onmessage=async ({data})=>{
        if(data?.jsonrpc!=='2.0')return;
        if(!data.method && pending.has(data.id)){
          const current=pending.get(data.id);
          pending.delete(data.id);
          clearTimeout(current.timer);
          if(data.error)current.reject(Error(data.error.message));
          else current.resolve(data.result);
          return;
        }
        if(data.method==='notifications/cancelled'){
          running.get(data.params?.requestId)?.abort();
          return;
        }
        if(data.method!=='component/invoke' || !Number.isSafeInteger(data.id))return;
        const operation=Object.hasOwn(tools,data.params?.name)?tools[data.params.name]:null;
        const abort=new AbortController();
        running.set(data.id,abort);
        const previous=idle;
        let release;
        idle=new Promise(resolve=>{release=resolve;});
        try{
          await previous;
          if(abort.signal.aborted)return;
          if(!operation)throw Error('ui.tools.unsupported_method');
          const result=await operation(data.params.arguments,abort.signal);
          if(!abort.signal.aborted)port.postMessage({jsonrpc:'2.0',id:data.id,result});
        }catch(error){
          if(!abort.signal.aborted)port.postMessage({jsonrpc:'2.0',id:data.id,error:{code:-32000,message:String(error?.payload ?? error?.message ?? error)}});
        }finally{running.delete(data.id);release();}
      };
      port.start();
      try {
        await component;
        await request('ui/initialize',{protocolVersion:componentWorld,nonce:event.data.nonce,appInfo:{name,version},appCapabilities:{tools:{names:Object.keys(tools)}}});
        notify('ui/notifications/initialized');
        resolve();
      }catch(error){
        // The host is already connected at this point; report initialization
        // failure instead of making it wait for an unrelated protocol timeout.
        notify('ui/initialization_failed',{message:String(error?.message ?? error).slice(0,512)});
        reject(error);
      }
    }
    addEventListener('message',accept);
    announce();
  });
  return {ready,notify,async request(method,params){
    await ready;
    return request(method,params);
  }};
}

// Bind a Jco-generated Component module inside the tool's own document.
export async function loadComponent(entry) {
  const url = new URL(entry, document.baseURI);
  const bindings = await import(url.href);
  const instance = await bindings.instantiate(async path => {
    const response = await fetch(new URL(path, url), {credentials:'omit'});
    if (!response.ok) throw Error('ui.tools.protocol');
    return WebAssembly.compileStreaming(response);
  }, {});
  const tool = instance['wasm-agent:ui-plugin/tool@1.0.0'];
  if (typeof tool?.invoke !== 'function') throw Error('ui.tools.protocol');
  return tool;
}

export function connectComponentView({component, operations, actions = {}, onResult, ...info}) {
  const tools = Object.fromEntries(operations.map(name => [name, async (args, signal) => {
    const tool = await component;
    signal.throwIfAborted();
    const result = await tool.invoke(name, JSON.stringify(args));
    signal.throwIfAborted();
    if (result.tag === 'json-value') {
      const value = JSON.parse(result.val);
      await onResult?.(name,value,signal);
      return value;
    }
    if (result.tag === 'browser-action' && Object.hasOwn(actions, result.val.tag)) {
      return actions[result.val.tag](result.val.val, signal);
    }
    throw Error('ui.tools.unsupported_method');
  }]));
  // Report compilation errors through the handshake even if fetch finishes before the port arrives.
  component.catch(()=>{});
  return connectView({...info, tools, component});
}
