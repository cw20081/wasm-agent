import {traceSignal} from './debug-log.mjs';
// Explicit grants cover only requests issued through this broker. They are not
// a security boundary for a same-origin, unsandboxed plugin.
import {isProxySchemeUrl,proxyFetch} from './proxy-scheme.js';
const key='wasm-agent-plugin-network-grants-v1';
const clipboardKey='wasm-agent-plugin-clipboard-grants-v1';
const read=()=>{try {const value=JSON.parse(localStorage.getItem(key)||'{}');return value&&typeof value==='object'&&!Array.isArray(value)?value:{};}catch{return {};}};
export const networkGrants=id=>Array.isArray(read()[id])?read()[id].filter(value=>typeof value==='string'):[];
export function revokeNetworkGrant(id,origin){const grants=read();grants[id]=networkGrants(id).filter(value=>value!==origin);localStorage.setItem(key,JSON.stringify(grants));dispatchEvent(new Event('wasm-agent-network-grants'));}
// Uninstall cleanup: a later plugin reusing the id inherits no grants.
// Parse strictly here: overwriting a corrupt grants object with {} would
// silently revoke every other plugin's grants, so fail visibly instead.
export function clearPluginGrants(id){
  const strict=storageKey=>{
    const raw=localStorage.getItem(storageKey);
    if(raw===null)return {};
    const value=JSON.parse(raw);
    if(!value||typeof value!=='object'||Array.isArray(value))
      throw Error('Stored plugin grants are corrupt: '+storageKey);
    return value;
  };
  const grants=strict(key);delete grants[id];
  const clipboard=strict(clipboardKey);delete clipboard[id];
  localStorage.setItem(key,JSON.stringify(grants));
  localStorage.setItem(clipboardKey,JSON.stringify(clipboard));
  dispatchEvent(new Event('wasm-agent-network-grants'));
}
// Loopback/private/link-local targets get an explicit warning in the grant
// prompt, and guest-net write methods to them are refused outright.
export function isPrivateOrigin(origin){
  let host;
  try {host=new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'');}catch{return false;}
  if(host==='localhost'||host.endsWith('.localhost')||host==='::1'||host==='0.0.0.0')return true;
  // IPv4-mapped/compatible IPv6 ([::ffff:127.0.0.1] normalizes to
  // [::ffff:7f00:1]): judge the embedded v4 address.
  const mapped=/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if(mapped){
    const hi=parseInt(mapped[1],16),lo=parseInt(mapped[2],16);
    host=`${hi>>8}.${hi&255}.${lo>>8}.${lo&255}`;
  }
  const v4=/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if(v4){
    const [a,b]=[Number(v4[1]),Number(v4[2])];
    return a===127||a===10||a===0||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||
      (a===169&&b===254)||(a===100&&b>=64&&b<=127);
  }
  // IPv6 unique-local/link-local only for IP literals: a public hostname
  // like fc.example.com must not be classified private.
  return host.includes(':') && /^(fc|fd|fe[89ab])/.test(host);
}
const pending=new Map();
export async function authorizePluginOrigin(id,name,origin,signal,method='GET'){
  signal?.throwIfAborted();
  method=String(method).toUpperCase();
  // GET and HEAD share the read-only origin scope; every other method is
  // granted separately, so a read approval never authorizes a write.
  const scope=method==='GET'||method==='HEAD'?origin:`${origin} ${method}`;
  if(networkGrants(id).includes(scope))return;
  const token=JSON.stringify([id,scope]);
  if(!pending.has(token)) pending.set(token,Promise.resolve().then(()=>{
    const tr=globalThis.wasmAgentTranslate;
    const display=`${origin} (${method})`;
    let text=tr?.('ui.tools.network_request',{plugin:name,origin:display}) || `Allow ${name} to connect to ${display}? This grants future brokered ${method} requests to this origin until revoked.`;
    if(isPrivateOrigin(origin))
      text+='\n'+(tr?.('ui.tools.network_private_warning') || 'Warning: this is a loopback/private-network address, not a public website.');
    if(!confirm(text))throw Error('Plugin network permission denied');
    const grants=read();grants[id]=[...new Set([...networkGrants(id),scope])];localStorage.setItem(key,JSON.stringify(grants));
    dispatchEvent(new Event('wasm-agent-network-grants'));
  }).finally(()=>pending.delete(token)));
  await pending.get(token);
  signal?.throwIfAborted();
}
// Clipboard reads require per-plugin consent, recorded like network grants.
// Writes keep the existing user-activation + length checks in the panel.
export const clipboardGranted=id=>{
  try {return JSON.parse(localStorage.getItem(clipboardKey)||'{}')[id]===true;}catch{return false;}
};
export function authorizeClipboardRead(id,name){
  if(clipboardGranted(id))return;
  // Auto mode （自動允許） suppresses this consent prompt like every other
  // non-domain approval; the grant is still recorded and revocable.
  if(globalThis.wasmAgentAutoAllow!==true){
  const tr=globalThis.wasmAgentTranslate;
  const text=tr?.('ui.tools.clipboard_request',{plugin:name}) ||
    `Allow ${name} to read your clipboard? This grant persists until the plugin is removed.`;
  if(!confirm(text))throw Error('Plugin clipboard permission denied');
  }
  let grants={};
  try {grants=JSON.parse(localStorage.getItem(clipboardKey)||'{}');}catch{}
  grants[id]=true;localStorage.setItem(clipboardKey,JSON.stringify(grants));
  dispatchEvent(new Event('wasm-agent-network-grants'));
}
export function revokeClipboardGrant(id){
  let grants={};
  try {grants=JSON.parse(localStorage.getItem(clipboardKey)||'{}');}catch{}
  delete grants[id];localStorage.setItem(clipboardKey,JSON.stringify(grants));
  dispatchEvent(new Event('wasm-agent-network-grants'));
}
// Plugin network requests: GET, HEAD and POST. POST (and GET) may carry an
// allowlisted header set; HEAD takes no custom headers (upstream discovery
// probing). Methods, headers and the text body are validated here again even
// though the frame already filters them: the MessagePort is not a trust
// boundary. Body is text only and capped at 1 MiB. Redirects fail closed.
const allowedHeaders=new Set(['authorization','content-type','accept','x-api-key','x-goog-api-key','anthropic-version','anthropic-dangerous-direct-browser-access']);
export async function pluginNetworkFetch(pkg,request,signal,socketOrigins=[]){
  // Custom scheme: route through the registered connection-proxy plugin.
  // The proxy layer authorizes the destination (scheme+host+plugin+method)
  // and follows redirects with re-authorization; header/body limits below
  // still apply to what a plugin may send.
  if(isProxySchemeUrl(request.url)){
    const method=(request.method || 'GET').toUpperCase();
    if(!['GET','HEAD','POST'].includes(method))throw Error('Plugin network broker supports GET, HEAD and POST only');
    const headers=[];
    for(const pair of request.headers || []){
      if(!Array.isArray(pair) || pair.length!==2 || typeof pair[0]!=='string' || typeof pair[1]!=='string' ||
        !allowedHeaders.has(pair[0].toLowerCase()) || /[\r\n]/.test(pair[1]))throw Error('Plugin network header not allowed');
      headers.push([pair[0],pair[1]]);
    }
    let body=null;
    if(method==='POST'){
      if(typeof request.body!=='string')throw Error('Plugin network POST body must be text');
      if(new TextEncoder().encode(request.body).length>1024*1024)throw Error('Plugin network request body exceeds 1 MiB');
      body=new TextEncoder().encode(request.body);
    }
    const response=await proxyFetch({url:request.url,method,headers,body},
      {signal,callerPluginId:pkg.id});
    const data=await response.arrayBuffer();
    if(data.byteLength>16*1024*1024)throw Error('Plugin network response exceeds 16 MiB');
    return {status:response.status,statusText:response.statusText,headers:[...response.headers],data};
  }
  const url=new URL(request.url);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hash)throw Error('Invalid plugin network URL');
  const method=(request.method || 'GET').toUpperCase();
  if(!['GET','HEAD','POST'].includes(method))throw Error('Plugin network broker supports GET, HEAD and POST only');
  const headers=[];
  for(const pair of request.headers || []){
    if(method==='HEAD')throw Error('Plugin network broker supports HEAD without custom headers');
    if(!Array.isArray(pair) || pair.length!==2 || typeof pair[0]!=='string' || typeof pair[1]!=='string' ||
      !allowedHeaders.has(pair[0].toLowerCase()) || /[\r\n]/.test(pair[1]))throw Error('Plugin network header not allowed');
    headers.push([pair[0],pair[1]]);
  }
  let body=null;
  if(method==='POST'){
    if(typeof request.body!=='string')throw Error('Plugin network POST body must be text');
    if(new TextEncoder().encode(request.body).length>1024*1024)throw Error('Plugin network request body exceeds 1 MiB');
    body=request.body;
  }
  if(method==='HEAD'){
    // Discovery can probe many endpoints in parallel. Reuse explicit grants
    // and the WebSocket origins authorized for this launch, without prompts.
    const socketOrigin=(url.protocol==='https:'?'wss:':'ws:')+'//'+url.host;
    if(!networkGrants(pkg.id).includes(url.origin) && !socketOrigins.includes(socketOrigin))
      throw Error('Plugin network HEAD origin is not authorized');
  } else {
    await authorizePluginOrigin(pkg.id,pkg.name,url.origin,signal,method);
  }
  signal?.throwIfAborted();
  // The companion provider route enforces redirect:error where the platform
  // allows it (extension always; userscript managers may follow first and
  // report the changed final URL). Do not use the artifact route, which
  // follows redirects by design.
  let available=globalThis.wasmAgentCompanions;
  if(!available?.extension && globalThis.wasmAgentProbeCompanions) available=await globalThis.wasmAgentProbeCompanions();
  signal?.throwIfAborted();
  const guestId=available?.extensionGuestHttp?'auto':available?.userscriptGuestHttp?'userscript':null;
  if(method==='HEAD' && guestId && globalThis.wasmAgentPlan){
    const call=globalThis.wasmAgentPlan(guestId,'http',JSON.stringify({route:'guest-http',url:url.href,method,headers:[]}),undefined,undefined,traceSignal(signal));
    const cancel=()=>call.cancel?.();
    signal?.addEventListener('abort',cancel,{once:true});
    try {
      const response=await call;
      signal?.throwIfAborted();
      if(response.url!==url.href || !Number.isInteger(response.status))
        throw Error('Invalid plugin network HEAD response from companion');
      return {status:response.status,statusText:'',headers:response.headers,data:new ArrayBuffer(0)};
    } finally {signal?.removeEventListener('abort',cancel);cancel();}
  }
  const providerId=available?.extension?'auto':available?.userscript?'userscript':null;
  if(method!=='HEAD' && providerId && globalThis.wasmAgentPlan){
    const pending=globalThis.wasmAgentPlan(providerId,'http',JSON.stringify({route:'provider',url:url.href,method,headers,body:body ?? '',stream:true,preserve_status:true}),undefined,undefined,traceSignal(signal));
    const cancel=()=>pending.cancel?.();signal?.addEventListener('abort',cancel,{once:true});
    try {
      const stream=await pending, chunks=[];let length=0;
      if(!stream?.reader)throw Error('Plugin network companion response unavailable');
      for(;;){signal?.throwIfAborted();const {done,value}=await stream.reader.read();if(done)break;length+=value.byteLength;if(length>16*1024*1024)throw Error('Plugin network response exceeds 16 MiB');chunks.push(value);}
      const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
      return {status:Number.isInteger(stream.status)?stream.status:200,statusText:'',
        headers:Array.isArray(stream.headers)?stream.headers:[],data:bytes.buffer};
    } finally {signal?.removeEventListener('abort',cancel);pending.cancel?.();}
  }
  // Redirects fail closed: checking the final URL after following it is too late.
  const response=await fetch(url.href,{method,headers:headers.length?Object.fromEntries(headers):undefined,body:method==='POST'?body:undefined,credentials:'omit',redirect:'error',cache:'no-store',signal});
  const data=await response.arrayBuffer();
  if(data.byteLength>16*1024*1024)throw Error('Plugin network response exceeds 16 MiB');
  return {status:response.status,statusText:response.statusText,headers:[...response.headers],data};
}
