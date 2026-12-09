// Explicit grants cover only requests issued through this broker. They are not
// a security boundary for a same-origin, unsandboxed plugin.
const key='wasm-agent-plugin-network-grants-v1';
const read=()=>{try {const value=JSON.parse(localStorage.getItem(key)||'{}');return value&&typeof value==='object'&&!Array.isArray(value)?value:{};}catch{return {};}};
export const networkGrants=id=>Array.isArray(read()[id])?read()[id].filter(value=>typeof value==='string'):[];
export function revokeNetworkGrant(id,origin){const grants=read();grants[id]=networkGrants(id).filter(value=>value!==origin);localStorage.setItem(key,JSON.stringify(grants));dispatchEvent(new Event('wasm-agent-network-grants'));}
const pending=new Map();
export async function authorizePluginOrigin(id,name,origin,signal){
  signal?.throwIfAborted();
  if(networkGrants(id).includes(origin))return;
  const token=JSON.stringify([id,origin]);
  if(!pending.has(token)) pending.set(token,Promise.resolve().then(()=>{
    const tr=globalThis.wasmAgentTranslate;
    const text=tr?.('ui.tools.network_request',{plugin:name,origin}) || `Allow ${name} to connect to ${origin}?`;
    if(!confirm(text))throw Error('Plugin network permission denied');
    const grants=read();grants[id]=[...new Set([...networkGrants(id),origin])];localStorage.setItem(key,JSON.stringify(grants));
    dispatchEvent(new Event('wasm-agent-network-grants'));
  }).finally(()=>pending.delete(token)));
  await pending.get(token);
  signal?.throwIfAborted();
}
export async function pluginNetworkFetch(pkg,request,signal){
  const url=new URL(request.url);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('Invalid plugin network URL');
  if(request.method!=='GET')throw Error('Plugin network broker supports GET only');
  await authorizePluginOrigin(pkg.id,pkg.name,url.origin,signal);
  signal?.throwIfAborted();
  // The extension provider route enforces redirect:error before making a
  // redirected request. Do not use the artifact route, which follows redirects.
  let available=globalThis.wasmAgentCompanions;
  if(!available?.extension && globalThis.wasmAgentProbeCompanions) available=await globalThis.wasmAgentProbeCompanions();
  if(available?.extension && globalThis.wasmAgentPlan){
    const pending=globalThis.wasmAgentPlan('auto','http',JSON.stringify({route:'provider',url:url.href,method:'GET',headers:[],body:'',stream:true}));
    const cancel=()=>pending.cancel?.();signal?.addEventListener('abort',cancel,{once:true});
    try {
      const stream=await pending, chunks=[];let length=0;
      if(!stream?.reader)throw Error('Plugin network extension response unavailable');
      for(;;){signal?.throwIfAborted();const {done,value}=await stream.reader.read();if(done)break;length+=value.byteLength;if(length>16*1024*1024)throw Error('Plugin network response exceeds 16 MiB');chunks.push(value);}
      const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
      return {status:200,statusText:'OK',headers:[],data:bytes.buffer};
    } finally {signal?.removeEventListener('abort',cancel);pending.cancel?.();}
  }
  // Redirects fail closed: checking the final URL after following it is too late.
  const response=await fetch(url.href,{method:'GET',credentials:'omit',redirect:'error',cache:'no-store',signal});
  const data=await response.arrayBuffer();
  if(data.byteLength>16*1024*1024)throw Error('Plugin network response exceeds 16 MiB');
  return {status:response.status,statusText:response.statusText,headers:[...response.headers],data};
}
