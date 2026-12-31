// Runs only in the opaque package frame. Files arrive from the host as snapshots.
import {init,parse} from 'es-module-lexer';
import {moduleSpecifier,packagePath} from './workspace-web-graph.js';
import workerBootstrap from './plugin-worker-bootstrap.txt';
import {readOnlyFileApi} from './plugin-workspace-port.mjs';
import {guestFetch} from './plugin-guest-fetch.js';

const virtualOrigin = 'https://workspace-plugin.invalid';
const virtualUrl = path => virtualOrigin + '/' + path.split('/').map(encodeURIComponent).join('/');
const scriptTypes = new Set(['','text/javascript','application/javascript','module']);
const mime = {
  js:'text/javascript', mjs:'text/javascript', css:'text/css', wasm:'application/wasm',
  json:'application/json', svg:'image/svg+xml', png:'image/png', gif:'image/gif',
  webp:'image/webp', jpg:'image/jpeg', jpeg:'image/jpeg', ico:'image/x-icon',
  woff:'font/woff', woff2:'font/woff2', ttf:'font/ttf',
};

async function mount({entry,files,resources={},bridge,storageState,launchConfig,validation=false,socketOrigins=[],allowRtc=false,offscreen=false},storagePort,networkPort,guestNetPort,proxyPort,filePort) {
  // Canvas-declared plugins: keep the WebGL drawing buffer readable so the
  // host-injected canvas_snapshot can capture the interface. Installed
  // before any package code runs, scoped to the declared selector.
  if (bridge?.canvasSelector) {
    const selector=bridge.canvasSelector;
    const original=HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext=function(type,options) {
      if ((type==='webgl' || type==='webgl2' || type==='experimental-webgl')) {
        try { if (this.matches(selector))
          return original.call(this,type,{...options,preserveDrawingBuffer:true}); } catch {}
      }
      return original.apply(this,arguments);
    };
  }
  // The bootstrap is trusted. Before package code runs, narrow connect-src
  // to the WebSocket origins authorized by the parent for this launch.
  const policy=document.createElement('meta');
  policy.httpEquiv='Content-Security-Policy';
  const allowedSockets=socketOrigins.filter(origin=>{
    try {const url=new URL(origin);return ['ws:', 'wss:'].includes(url.protocol)&&origin===url.origin;}
    catch {return false;}
  });
  policy.content=['connect-src','blob:','data:',...allowedSockets].join(' ');
  document.head.append(policy);
  // Remove direct-egress APIs the CSP cannot govern (RTC is not covered by
  // connect-src; navigate-to is deprecated and unsupported in Firefox).
  // Package code only runs through this mount, so deleting here is before
  // any plugin code. RTC stays only for plugins that declared native
  // network (e.g. Tailscale WebRTC) and passed the install disclosure.
  const egressApis=['WebTransport','EventSource','BroadcastChannel','SharedWorker',
    ...(allowRtc?[]:['RTCPeerConnection','webkitRTCPeerConnection'])];
  for(const capability of egressApis) {
    try {Object.defineProperty(globalThis,capability,{value:undefined,configurable:true});}catch{}
  }
  try {Object.defineProperty(navigator,'sendBeacon',{value:undefined,configurable:true});}catch{}
  await init;
  // Connection-proxy handler: the host routes custom-scheme requests
  // (e.g. tail://, already rewritten to the target scheme) to this plugin
  // as plain HTTP. The plugin registers one handler receiving
  // {method,url,headers,body:Uint8Array|null,signal} and returning a
  // Response (or {status,statusText,headers,body}). How it connects --
  // login, tunnel, DNS -- is entirely the plugin's business.
  let proxyHandler=null;
  Object.defineProperty(globalThis,'wasmAgentProxy',{value:Object.freeze({
    onFetch(handler){
      if(typeof handler!=='function')throw Error('wasmAgentProxy.onFetch expects a function');
      proxyHandler=handler;
    },
  })});
  if(proxyPort){
    const proxyPending=new Map();
    proxyPort.onmessage=async ({data})=>{
      const id=data?.id;
      if(!Number.isSafeInteger(id))return;
      if(data.op==='cancel'){proxyPending.get(id)?.abort();return;}
      if(data.op==='pull'){proxyPending.get(id)?.pull();return;}
      if(data.op!=='fetch'||proxyPending.has(id))return;
      if(!proxyHandler){
        proxyPort.postMessage({id,error:'Proxy plugin did not register a wasmAgentProxy.onFetch handler',code:'proxy-not-ready'});
        return;
      }
      const controller=new AbortController();
      let credit=false,resume;
      const entry={abort:()=>{controller.abort();resume?.();},
        pull(){credit=true;resume?.();},
        async take(){if(!credit&&!controller.signal.aborted)await new Promise(r=>{resume=r;});resume=undefined;credit=false;}};
      proxyPending.set(id,entry);
      try {
        const req=data.request||{};
        const body=req.bodyB64?Uint8Array.from(atob(req.bodyB64),c=>c.charCodeAt(0)):null;
        const result=await proxyHandler({method:req.method||'GET',url:req.url,
          headers:req.headers||[],body,signal:controller.signal});
        controller.signal.throwIfAborted();
        const isResponse=result instanceof Response;
        const status=isResponse?result.status:result?.status;
        if(!Number.isInteger(status))throw Error('Proxy handler must return a Response or {status,headers,body}');
        const headers=isResponse?[...result.headers]:(result.headers||[]);
        proxyPort.postMessage({id,head:{status,statusText:isResponse?result.statusText:(result.statusText||''),headers}});
        let stream=isResponse?result.body:null;
        if(!stream&&result.body!=null)
          stream=new Response(result.body).body;
        if(stream){
          const reader=stream.getReader();
          try {
            for(;;){
              await entry.take();
              controller.signal.throwIfAborted();
              const {done,value}=await reader.read();
              if(done)break;
              const chunk=value.slice().buffer;
              proxyPort.postMessage({id,chunk},[chunk]);
            }
          } finally {reader.releaseLock?.();}
        }
        proxyPort.postMessage({id,done:true});
      } catch(error) {
        if(!controller.signal.aborted)
          proxyPort.postMessage({id,error:String(error?.message||error),code:error?.code||'proxy-error'});
      } finally {proxyPending.delete(id);}
    };
  }
  // guest-net — host-provided RPC port for the guest's HTTP/DNS egress.
  // doh(name) -> {answers:[ip...], via}; fetchStream(url, cb) streams the body
  // in bounded chunks with cb.onHead({status, via, finalUrl, headers?}).
  let guestNetSeq=0;
  const guestNetWaiting=new Map();
  if(guestNetPort){
    guestNetPort.onmessage=({data})=>{
      const waiting=guestNetWaiting.get(data?.id);if(!waiting)return;
      if(data.chunk!==undefined){waiting.onChunk?.(new Uint8Array(data.chunk));return;}
      if(data.head!==undefined){waiting.onHead?.(data.head);return;}
      guestNetWaiting.delete(data.id);
      if(data.error)waiting.reject(new Error(data.error));
      else waiting.resolve(data);
    };
    const guestNet={
      doh:name=>new Promise((resolve,reject)=>{
        const id=++guestNetSeq;guestNetWaiting.set(id,{resolve,reject});
        guestNetPort.postMessage({id,op:'doh',name});
      }),
      fetchStream:(url,cb,opts)=>{
        const id=++guestNetSeq;
        const promise=new Promise((resolve,reject)=>{
          guestNetWaiting.set(id,{resolve,reject,onHead:cb?.onHead,onChunk:cb?.onChunk});
          guestNetPort.postMessage({id,op:'fetch',url,method:opts?.method,headers:opts?.headers,
            bodyB64:opts?.bodyB64,contentType:opts?.contentType,pull:opts?.pull});
        });
        return {id,promise,pull:()=>guestNetPort.postMessage({id,op:'pull'}),cancel:()=>{
          const waiting=guestNetWaiting.get(id);
          if(!waiting)return;
          guestNetWaiting.delete(id);
          waiting.reject(new DOMException('Guest request cancelled','AbortError'));
          guestNetPort.postMessage({id,op:'cancel'});
        }};
      },
      // PROBE: guest-net CA op (CA-PROVISIONING-DESIGN.md §4.1) — returns the
      // MITM CA PEM {pem, source} for guest auto-provisioning.
      ca:()=>new Promise((resolve,reject)=>{
        const id=++guestNetSeq;guestNetWaiting.set(id,{resolve,reject});
        guestNetPort.postMessage({id,op:'ca'});
      }),
      // PROBE: guest-net CA publish (API-CONTRACT.md §5 Plan A) — the frame
      // owns the rustls CA; it publishes only the certificate PEM to the
      // host channel for this frame. The private
      // key NEVER travels this channel.
      caSet:(pem)=>new Promise((resolve,reject)=>{
        const id=++guestNetSeq;guestNetWaiting.set(id,{resolve,reject});
        guestNetPort.postMessage({id,op:'ca-set',pem});
      }),
    };
    globalThis.wasmAgentGuestNet={...guestNet,fetch:(url,options)=>guestFetch(guestNet,url,options)};
  }
  if(filePort && !validation && !offscreen)
    Object.defineProperty(globalThis,'wasmAgentWorkspaceFiles',{value:readOnlyFileApi(filePort)});
  if(launchConfig!==undefined)
    Object.defineProperty(globalThis,'wasmAgentLaunchConfig',{value:launchConfig});
  Object.defineProperty(globalThis,'wasmAgentWorkspaceValidation',{value:validation});
  if(storageState && storagePort) {
    const data=new Map(Object.entries(storageState).filter(([key,value])=>typeof key==='string' && typeof value==='string'));
    const save=()=>storagePort.postMessage({state:Object.fromEntries(data)});
    const storage={get length(){return data.size;},key:index=>[...data.keys()][index] ?? null,
      getItem:key=>data.get(String(key)) ?? null,
      setItem(key,value){data.set(String(key),String(value));save();},
      removeItem(key){data.delete(String(key));save();},clear(){data.clear();save();}};
    Object.defineProperty(globalThis,'localStorage',{configurable:true,value:storage});
  }
  const byPath = new Map(files.map(({path,file})=>[path,file]));
  const urls = new Map(), modules = new Map(), stylesInProgress = new Set();
  const decoder = new TextDecoder('utf-8',{fatal:true});
  const nativeFetch = globalThis.fetch.bind(globalThis);
  let networkSequence=0;
  const networkWaiting=new Map();
  if(networkPort)networkPort.onmessage=({data})=>{
    const waiting=networkWaiting.get(data?.id);if(!waiting)return;networkWaiting.delete(data.id);
    if(data.error)waiting.reject(Error(data.error));
    else waiting.resolve(new Response(waiting.method==='HEAD' || [204,205,304].includes(data.result.status) ? null : data.result.data,{status:data.result.status,statusText:data.result.statusText,headers:data.result.headers}));
  };
  const networkFetch=(input,options)=>{
    if(!networkPort)return Promise.reject(Error('Plugin network broker unavailable'));
    const request=new Request(input,options);
    const method=request.method.toUpperCase();
    if(!['GET','HEAD','POST'].includes(method))return Promise.reject(Error('Plugin network broker supports GET, HEAD and POST only'));
    if(method==='HEAD'&&[...request.headers].length)return Promise.reject(Error('Plugin network broker supports HEAD without custom headers'));
    if(request.signal.aborted)return Promise.reject(request.signal.reason);
    // The host re-validates method, headers and body; filter here so a
    // rejected header fails fast instead of travelling over the port.
    const allowed=new Set(['authorization','content-type','accept','x-api-key','x-goog-api-key','anthropic-version','anthropic-dangerous-direct-browser-access']);
    const headers=[];
    request.headers.forEach((value,key)=>{if(allowed.has(key.toLowerCase()))headers.push([key,value]);});
    const id=++networkSequence;
    const send=async ()=>{
      let body=null;
      if(method==='POST'){
        body=await request.text();
        if(new TextEncoder().encode(body).length>1024*1024)throw Error('Plugin network request body exceeds 1 MiB');
      }
      return new Promise((resolve,reject)=>{networkWaiting.set(id,{resolve,reject,method});networkPort.postMessage({id,request:{url:request.url,method,headers:method==='HEAD'?[]:headers,body}});});
    };
    return send();
  };
  const resourceResponse=(file,input,options)=>{
    const method=(options?.method ?? input?.method ?? 'GET').toUpperCase();
    const headers=new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(options?.headers).forEach((value,key)=>headers.set(key,value));
    if(method!=='GET' && method!=='HEAD') throw Error('Package resources are read-only');
    const common={'Accept-Ranges':'bytes','Content-Length':String(file.size),'Content-Type':file.type || 'application/octet-stream'};
    if(method==='HEAD') return Promise.resolve(new Response(null,{status:200,headers:common}));
    const range=headers.get('range');
    if(!range)return Promise.resolve(new Response(file,{status:200,headers:common}));
    const match=/^bytes=(\d*)-(\d*)$/i.exec(range.trim());
    if(!match || (!match[1]&&!match[2]))return Promise.resolve(new Response(null,{status:416,headers:{'Content-Range':`bytes */${file.size}`}}));
    const suffix=!match[1];
    let start=suffix?Math.max(0,file.size-Number(match[2])):Number(match[1]);
    let end=suffix?file.size-1:match[2]?Math.min(Number(match[2]),file.size-1):file.size-1;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=file.size)
      return Promise.resolve(new Response(null,{status:416,headers:{'Content-Range':`bytes */${file.size}`}}));
    return Promise.resolve(new Response(file.slice(start,end+1),{status:206,headers:{...common,'Content-Length':String(end-start+1),'Content-Range':`bytes ${start}-${end}/${file.size}`}}));
  };
  // Some engines expose the property to feature detection, but its getter
  // throws in this frame. Advertise the actual absence to packaged apps.
  try {void navigator.serviceWorker;}
  catch {
    if (Object.getOwnPropertyDescriptor(Navigator.prototype,'serviceWorker')?.configurable)
      delete Navigator.prototype.serviceWorker;
  }
  const blob = (data,type) => URL.createObjectURL(new Blob([data],{type}));
  const get = path => {
    const file = byPath.get(path);
    if (!file) throw Error('Missing package resource: '+path);
    return file;
  };
  function resolve(base,reference) {
    if (Object.hasOwn(resources,reference)) return resources[reference];
    if (reference.startsWith(virtualOrigin+'/')) reference=reference.slice(virtualOrigin.length);
    const path=packagePath(base,reference);
    if (!path) throw Error('Unsupported package resource: '+reference);
    return path;
  }
  function asset(path) {
    if (urls.has(path)) return urls.get(path);
    const url=blob(get(path),mime[path.split('.').at(-1).toLowerCase()] || 'application/octet-stream');
    urls.set(path,url);
    return url;
  }
  function translateModule(path,source) {
    const [imports]=parse(source);
    const replacements=[];
    for (const item of imports) {
      if (item.d === -2) {
        // Preserve a hierarchical URL for new URL("./resource", import.meta.url).
        const property=/^\s*\.\s*(url|resolve)\b/.exec(source.slice(item.e));
        if (property) {
          const value=property[1]==='url' ? JSON.stringify(virtualUrl(path)) :
            '(reference=>globalThis.wasmAgentPackageSpecifier(reference,'+JSON.stringify(path)+'))';
          replacements.push([item.s,item.e+property[0].length,value]);
        }
        continue;
      }
      const raw=source.slice(item.s,item.e);
      const literal=moduleSpecifier(source,item);
      if (literal === undefined && item.d>=0) {
        // Vite's dynamic imports resolve against the module, not the bootstrap document.
        replacements.push([item.s,item.e,'globalThis.wasmAgentPackageSpecifier('+source.slice(item.s,item.e)+','+JSON.stringify(path)+')']);
        continue;
      }
      if (item.d>=0 && /^(?:node:|data:|blob:)/.test(literal ?? '')) continue;
      if (!literal || !literal.startsWith('.') && !literal.startsWith('/') && !literal.startsWith(virtualOrigin+'/'))
        throw Error('Unsupported module specifier in '+path+': '+raw);
      const target=virtualUrl(resolve(path,literal));
      replacements.push([item.s,item.e,item.d>=0?JSON.stringify(target):target]);
    }
    for (const [start,end,value] of replacements.reverse()) source=source.slice(0,start)+value+source.slice(end);
    return source;
  }
  globalThis.wasmAgentWorkspaceBase=virtualUrl(entry);
  globalThis.wasmAgentPackageSpecifier=(reference,base)=>{
    const value=String(reference);
    return /^(blob:|data:|node:)/.test(value)?value:virtualUrl(resolve(base,value));
  };
  const href=Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype,'href');
  Object.defineProperty(HTMLLinkElement.prototype,'href',{...href,set(value){
    if(this.rel==='modulepreload') {
      // The module loader already fetches every transitive dependency.
      return;
    }
    if(this.rel==='stylesheet' && !String(value).startsWith('blob:')) {
      stylesheet(resolve(entry,String(value))).then(url=>href.set.call(this,url),
        ()=>this.dispatchEvent(new Event('error')));
      return;
    }
    href.set.call(this,value);
  }});
  globalThis.fetch=(input,options)=>{
    const value=typeof input==='string' || input instanceof URL ? String(input) : input.url;
    if (/^(blob:|data:)/.test(value)) return nativeFetch(input,options);
    if (/^https?:/i.test(value) && !value.startsWith(virtualOrigin+'/')) return networkFetch(input,options);
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^(?:https?:|blob:|data:|file:|javascript:|about:|ws:|wss:)/i.test(value)) return networkFetch(input,options);
    try {
      const path=resolve(entry,value);
      options?.signal?.throwIfAborted();
      return resourceResponse(get(path),input,options);
    } catch(error) { return Promise.reject(error); }
  };
  const NativeWorker=globalThis.Worker;
  if (NativeWorker) globalThis.Worker=class extends NativeWorker {
    constructor(reference,options) {
      const value=String(reference);
      const blobModule=value.startsWith('blob:');
      if(blobModule && options?.type!=='module') {super(value,options);return;}
      const path=blobModule ? value : resolve(entry,value);
      if(options?.type!=='module') {super(asset(path),options);return;}
      const config={origin:virtualOrigin,allowRtc,resources,assets:Object.fromEntries([...byPath.keys()].map(key=>[key,asset(key)])),
        modules:Object.fromEntries([...modules].map(([url,blob])=>[decodeURIComponent(new URL(url).pathname.slice(1)),blob]))};
      const bootstrap=blob(workerBootstrap,'text/javascript');
      super(bootstrap,{...options,type:'classic'});
      const link=new MessageChannel();
      link.port1.onmessage=async ({data})=>{if(!Number.isSafeInteger(data?.id))return;
        try {const response=await networkFetch(data.url,{method:data.method ?? 'GET'});const bytes=await response.arrayBuffer();link.port1.postMessage({id:data.id,result:{data:bytes,status:response.status,statusText:response.statusText,headers:[...response.headers]}},[bytes]);}
        catch(error){link.port1.postMessage({id:data.id,error:String(error.message||error)});}
      };
      this.postMessage({config,entry:path,bootstrap},[link.port2]);
      this.addEventListener('error',event=>console.error('[WASM Plugin] module worker failed:',path,event.message || 'worker load error'));
    }
  };
  const template=document.createElement('template');
  template.innerHTML=await get(entry).text();
  const content=template.content;
  if(content.querySelector('base, iframe, frame, object, embed, script[type="importmap"], meta[http-equiv]'))
    throw Error('Unsupported element in package entry');
  async function css(path,source) {
    const pattern=/@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s;)]+))\s*\)?|url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]*))\s*\)/gi;
    const replacements=[];
    for (const match of source.matchAll(pattern)) {
      const reference=match.slice(1).find(value=>value!==undefined);
      if(!reference || /^(?:data:|#)/i.test(reference)) continue;
      const target=resolve(path,reference);
      const style=match[0].toLowerCase().startsWith('@import');
      const url=style ? await stylesheet(target):asset(target);
      replacements.push([match.index,match.index+match[0].length,(style?'@import ':'')+'url("'+url+'")']);
    }
    for(const [start,end,value] of replacements.reverse()) source=source.slice(0,start)+value+source.slice(end);
    return source;
  }
  async function stylesheet(path) {
    if (stylesInProgress.has(path)) throw Error('Cyclic CSS @import: '+path);
    if (urls.has(path)) return urls.get(path);
    stylesInProgress.add(path);
    try {
      const url=blob(await css(path,await get(path).text()),'text/css');
      urls.set(path,url);
      return url;
    } finally {stylesInProgress.delete(path);}
  }
  for (const el of content.querySelectorAll('link[rel="stylesheet"][href]'))
    el.setAttribute('href',await stylesheet(resolve(entry,el.getAttribute('href'))));
  for (const el of content.querySelectorAll('style,[style]')) {
    if(el.hasAttribute('style')) el.setAttribute('style',await css(entry,el.getAttribute('style')));
    if(el.localName==='style') el.textContent=await css(entry,el.textContent);
  }
  for (const el of content.querySelectorAll('img[src],source[src],audio[src],video[src],video[poster]')) {
    for(const attr of ['src','poster']) {
      const value=el.getAttribute(attr);
      if(value && !value.startsWith('data:')) el.setAttribute(attr,asset(resolve(entry,value)));
    }
  }
  for (const el of content.querySelectorAll('link:not([rel="stylesheet"])')) el.remove();

  const scripts=[];
  const classicPaths=new Set();
  for (const el of content.querySelectorAll('script')) {
    const type=el.getAttribute('type')?.trim().toLowerCase() || '';
    if(!scriptTypes.has(type)) continue;
    const src=el.getAttribute('src');
    const path=src?resolve(entry,src):entry;
    if(src && type!=='module') classicPaths.add(path);
    scripts.push({type,path,attributes:[...el.attributes].map(({name,value})=>[name,value]),src,text:el.textContent});
    el.replaceWith(document.createComment('package script'));
  }
  for (const [path,file] of byPath) {
    if (/\.m?js$/i.test(path) && !classicPaths.has(path)) {
      const source=decoder.decode(await file.arrayBuffer());
      modules.set(virtualUrl(path),blob(translateModule(path,source),'text/javascript'));
    }
  }
  const map=document.createElement('script');
  map.type='importmap';
  map.textContent=JSON.stringify({imports:Object.fromEntries(modules)});
  document.head.append(map);

  document.body.replaceChildren(content);
  // Start the generic adapter independently of application module evaluation.
  // A module may await a long-running boot before its load event fires; the
  // adapter must already be listening so it can report startup errors.
  let bridgeLoaded=Promise.resolve();
  if(bridge) {
    const script=document.createElement('script');
    script.type='module';
    script.dataset.wasmAgentJavascript='';
    script.dataset.config=bridge.config;
    if (offscreen) script.dataset.offscreen='';
    script.src=modules.get(virtualUrl(bridge.script));
    bridgeLoaded=new Promise((resolve,reject)=>{
      script.onload=resolve;
      script.onerror=()=>reject(Error('Unable to load package bridge'));
    });
    document.body.append(script);
    // Attach a handler immediately while application scripts are loading.
    bridgeLoaded.catch(()=>{});
  }
  for (const {type,path,attributes,src,text} of scripts) {
    const script=document.createElement('script');
    for (const [name,value] of attributes) if(!['src','integrity','crossorigin','async','defer'].includes(name)) script.setAttribute(name,value);
    script.async=false;
    script.src=type==='module'
      ? src ? modules.get(virtualUrl(path)) : blob(translateModule(path,text),'text/javascript')
      : src ? blob((await get(path).text()).replace(/^[ \t]*\/\/[#@][ \t]*sourceMappingURL=.*$/gm,''),'text/javascript') : blob(text,'text/javascript');
    await new Promise((resolve,reject)=>{
      script.onload=resolve;
      script.onerror=()=>reject(Error('Unable to load package script: '+path));
      document.body.append(script);
    });
  }
  await bridgeLoaded;
  return {proxyHandler:!!proxyHandler};
}

if (parent!==window && (self.origin==='null' || self.origin===location.origin)) {
  const accept=event=>{
    if(event.source!==parent || event.data?.type!=='wasm-agent-workspace-mount' || event.ports.length<1 || event.ports.length>6) return;
    removeEventListener('message',accept);
    const port=event.ports[0];
    let idx=1;
    const storagePort=event.data.hasStorage?event.ports[idx++]:undefined;
    const networkPort=event.data.hasNetwork?event.ports[idx++]:undefined;
    const guestNetPort=event.data.hasGuestNet?event.ports[idx++]:undefined; // PROBE: guest-net
    const proxyPort=event.data.hasProxy?event.ports[idx++]:undefined;
    const filePort=event.data.hasWorkspaceFiles?event.ports[idx++]:undefined;
    mount(event.data,storagePort,networkPort,guestNetPort,proxyPort,filePort).then(result=>{proxyPort?.postMessage({op:'ready',proxyHandler:!!result?.proxyHandler});port.postMessage({ok:true,proxyHandler:!!result?.proxyHandler});},error=>port.postMessage({error:String(error.message || error)}))
      .finally(()=>port.close());
  };
  addEventListener('message',accept);
}
