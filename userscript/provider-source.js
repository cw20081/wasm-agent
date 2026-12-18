// ==UserScript==
// @name         wasm-agent provider bridge
// @namespace    wasm-agent
// @version      1.4.1
// @downloadURL  https://raw.githubusercontent.com/cw20081/wasm-agent/main/userscript/wasm-agent.user.js
// @updateURL    https://raw.githubusercontent.com/cw20081/wasm-agent/main/userscript/wasm-agent.user.js
// @description  OAuth and HTTP bridge for the wasm-agent application
// @match        http://*/*
// @match        https://*/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM.closeTab
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_openInTab
// @grant        GM_info
// @grant        GM.openInTab
// @grant        GM.info
// @grant        GM_getTab
// @grant        GM_saveTab
// @grant        GM.getTab
// @grant        GM.saveTab
// @grant        GM_registerMenuCommand
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @grant        GM.registerMenuCommand
// @connect      *
// ==/UserScript==
(() => {
  'use strict';
  const catalogs = /* I18N_CATALOG */;
  const text = (locale, id) => catalogs[locale]?.[id] ?? catalogs.en[id] ?? id;
  // App origins live in GM storage (menu commands below), not in this file, so the official
  // file stays byte-identical for everyone and can be hash-verified as-is. The constants are
  // only the factory defaults; never edit them to add an origin, use the menu instead.
  // @downloadURL/@updateURL above pin the official HTTPS source; they only take effect once
  // this file is pushed to that repository path.
  const defaultAllowedOrigins = ['http://localhost:8080', 'http://127.0.0.1:8080'];
  // Optional restriction to exact HTTPS origins. An empty list uses the manager's site permissions.
  const defaultTargetOrigins = [];
  const validOrigin = value => {
    try { const url = new URL(value); return url.origin === value &&
      (url.protocol === 'https:' || (url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))); } catch { return false; }
  };
  const storedOrigins = (key, fallback) => {
    try {
      const value = typeof GM_getValue === 'function' ? GM_getValue(key) : undefined;
      const parsed = typeof value === 'string' ? JSON.parse(value) : value;
      return Array.isArray(parsed) && parsed.every(validOrigin) ? parsed : fallback;
    } catch { return fallback; }
  };
  const allowedOrigins = storedOrigins('wasm-agent:allowedOrigins', defaultAllowedOrigins);
  const targetOrigins = storedOrigins('wasm-agent:targetOrigins', defaultTargetOrigins);
  const configureOrigins = (key, current, label) => {
    const input = prompt(label + ' (exact origins, comma separated; empty = defaults)', current.join(', '));
    if (input === null) return;
    const origins = input.split(/[\s,]+/).filter(Boolean);
    if (!origins.every(validOrigin)) { alert('Invalid origin: use exact https origins (http only for loopback).'); return; }
    const value = JSON.stringify(origins);
    if (typeof GM_setValue === 'function') GM_setValue(key, value);
    else if (typeof GM !== 'undefined') void GM.setValue(key, value);
    alert('Saved. Reload the app and target pages.');
  };
  const registerMenu = typeof GM_registerMenuCommand === 'function' ? GM_registerMenuCommand
    : (typeof GM !== 'undefined' && typeof GM.registerMenuCommand === 'function' ? GM.registerMenuCommand.bind(GM) : null);
  registerMenu?.('wasm-agent: set app origins', () =>
    configureOrigins('wasm-agent:allowedOrigins', allowedOrigins, 'wasm-agent app origins (allowedOrigins)'));
  registerMenu?.('wasm-agent: set target origins', () =>
    configureOrigins('wasm-agent:targetOrigins', targetOrigins, 'wasm-agent target origins (targetOrigins, empty = any https)'));
  // A target page may redirect to another host (renamed or regional sites, login hops, CDNs). The agent can
  // already navigate to any https site, so following a redirect grants it nothing extra. Redirects are still
  // refused when they downgrade https to http or land on the app itself / OpenAI. Set to false to require
  // the same host (or its www. variant) as before.
  const allowCrossHostRedirects = true;
  // Console diagnostics: host names and failure reasons only, never tickets, keys, URLs paths or page content.
  const debug = true;
  // Also log one line on every https page this script runs on (host name only), so a popup that "never
  // pairs" can be told apart from "the script did not run there". Turn off after debugging.
  const verbose = false;
  // Open a background target with the manager's GM_openInTab (active:false) instead of a popup, when the
  // manager supports it. Off by default because support differs per manager.
  const useManagerTabInBackground = false;
  const isApp = allowedOrigins.includes(location.origin);
  const isTarget = url => url.protocol === 'https:' && !url.username && !url.password &&
    !allowedOrigins.includes(url.origin) && !['auth.openai.com','chatgpt.com'].includes(url.hostname) &&
    (!targetOrigins.length || targetOrigins.includes(url.origin));
  if (window.top !== window.self || (!isApp && !isTarget(location))) return;
  if (verbose) console.info('[browser-controller] bridge entry on ' + location.hostname);
  const gmApi = typeof GM !== 'undefined' ? GM : globalThis.GM;
  const safariManager = /(?:^|\b)userscripts(?:\b|$)/i.test((typeof GM_info === 'object' ? GM_info : gmApi?.info)?.scriptHandler || '');
  const xhrApi = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : gmApi?.xmlHttpRequest?.bind(gmApi);
  function bridgeXHR(options) {
    if (!xhrApi) throw Error('USERSCRIPT_XHR_UNAVAILABLE');
    // Preserve the original GM XHR behavior on Safari as well. Managers may
    // ignore anonymous or redirect:error; these options are best-effort there.
    const result = xhrApi(options);
    // Some managers return a thenable with abort; consume rejection without duplicating onload.
    if (typeof result?.catch === 'function') result.catch(() => options.onerror?.());
    return result;
  }
  // Generated by tools/build-companion-manifest.py; do not edit by hand. This is a runtime
  // self-report: it lets the app tell native/outdated/unknown apart, but a forged script can
  // copy these strings, so it does not prove authenticity. Real verification is the app's
  // file verifier (SHA-256 + size against the manifest built into the app) before install.
  const companionBuildHash = '68551b9f1a8620e8a2b552bfb1373182aaab7038bc7893b73f99d38cc3240d09';
  const companionIdentity = () => ({kind: 'userscript',
    version: (typeof GM_info === 'object' ? GM_info : gmApi?.info)?.script?.version ?? '1.4.1',
    buildHash: companionBuildHash, protocol: 1, integrity: null});
  /* BROWSER_BLOCK */

  const browser = createUserscriptBrowser(isApp, isTarget);
  if (!isApp) return;
  const issuer = 'https://auth.openai.com', resource = 'https://api.openai.com/v1';
  const redirect = 'http://127.0.0.1:1455/auth/callback';
  const client = 'app_EMoamEEZ73f0CkXaXp7hrann';
  const routes = {
    models:[resource+'/models','GET'], responses:[resource+'/responses','POST'],
    chat:[resource+'/chat/completions','POST'], token:[issuer+'/api/accounts/oauth/token','POST'],
    jwks:[issuer+'/.well-known/jwks.json','GET'], codex_token:[issuer+'/oauth/token','POST'],
    codex_models:['https://chatgpt.com/backend-api/codex/models?client_version=0.167.1','GET'],
    codex_responses:['https://chatgpt.com/backend-api/codex/responses','POST']
  };
  const b64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
  const random = () => b64(crypto.getRandomValues(new Uint8Array(32)));
  const request = options => new Promise((resolve,reject) => bridgeXHR({...options, anonymous:true, nocache:true, redirect:'error', timeout:30000,
    onload:resolve, onerror:()=>reject(Error('auth.network.failed')), ontimeout:()=>reject(Error('auth.network.timeout'))}));
  const json = response => { if (response.status < 200 || response.status >= 300) throw Error('HTTP '+response.status); return JSON.parse(response.responseText); };
  async function login(payload, send, isClosed, locale) {
    const textForLocale = id => text(locale, id);
    if (payload.device) {
      const post = async (path, body) => request({url:issuer+path,method:'POST',headers:{'Content-Type':'application/json'},data:JSON.stringify(body)});
      const data = json(await post('/api/accounts/deviceauth/usercode',{client_id:client}));
      const code = data.user_code || data.usercode;
      if (!code || !data.device_auth_id) throw Error('auth.device.incomplete_response');
      send({type:'progress',messageId:'auth.device.prompt',args:{code}});
      window.open(issuer+'/codex/device','_blank');
      const deadline = Date.now()+900000;
      while (Date.now()<deadline && !isClosed()) {
        await new Promise(r=>setTimeout(r,Math.max(1,Number(data.interval)||5)*1000));
        if (isClosed()) throw Error('auth.login.canceled');
        const response = await post('/api/accounts/deviceauth/token',{device_auth_id:data.device_auth_id,user_code:code});
        if (response.status===403 || response.status===404) continue;
        const result = json(response);
        if (!result.authorization_code || !result.code_verifier) throw Error('auth.device.incomplete_response');
        return {device:true,client_id:client,code:result.authorization_code,code_verifier:result.code_verifier,host_id:payload.host_id};
      }
      throw Error('auth.device.timeout_or_canceled');
    }
    const verifier=random(), state=random(), nonce=random();
    const challenge=b64(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
    const url=new URL(issuer+'/api/accounts/authorize');
    url.search=new URLSearchParams({client_id:'dynamic_agent_client',agent_name_hint:'wasm-agent',ext_agent_host_id:payload.host_id,response_type:'code',redirect_uri:redirect,scope:'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',resource,state,nonce,code_challenge_method:'S256',code_challenge:challenge});
    const callback = await new Promise((resolve,reject) => {
      const panel=document.createElement('div');
      panel.style.cssText='position:fixed;z-index:2147483647;left:1em;top:1em;background:white;color:black;padding:1em;font:16px sans-serif;max-width:90vw';
      const text=document.createElement('p'); text.textContent=catalogs[locale]?.['userscript.callback.prompt'] ?? catalogs.en['userscript.callback.prompt'];
      const link=document.createElement('a'); link.href=url.href; link.target='_blank'; link.rel='noopener'; link.textContent=textForLocale('userscript.callback.open');
      const input=document.createElement('input'); input.type='password'; input.style.width='95%';
      const button=document.createElement('button'); button.textContent=textForLocale('userscript.callback.verify');
      const cancel=document.createElement('button'); cancel.textContent=textForLocale('userscript.callback.cancel');
      panel.append(text,link,input,button,cancel); document.documentElement.append(panel);
      const timer=setInterval(()=>{if(isClosed()){clearInterval(timer);panel.remove();reject(Error('auth.login.canceled'));}},1000);
      button.onclick=()=>{const value=input.value;input.value='';clearInterval(timer);panel.remove();resolve(value);};
      cancel.onclick=()=>{clearInterval(timer);panel.remove();reject(Error('auth.login.canceled'));};
      window.open(url.href,'_blank');
    });
    const result=new URL(callback);
    if(result.origin+result.pathname!==redirect || result.searchParams.get('state')!==state) throw Error('auth.oauth.callback_mismatch');
    const code=result.searchParams.get('code'), id=result.searchParams.get('client_id');
    if(!code || !id?.startsWith('oaiapp_')) throw Error('auth.oauth.incomplete_callback_userscript');
    return {client_id:id,code,code_verifier:verifier,nonce,host_id:payload.host_id};
  }
  function openHttp(payload, send, state) {
    if (payload.route === 'artifact') {
      const url = new URL(payload.url);
      if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.hash) throw Error('auth.provider.invalid_url');
      let bytes, offset=0, waiting=false;
      const flush=()=>{
        if (!waiting || !bytes) return;
        waiting=false;
        const end=Math.min(offset+65536,bytes.length);
        send({type:'chunk',bytes:Array.from(bytes.subarray(offset,end)),done:offset===bytes.length});
        offset=end;
      };
      state.pull=()=>{waiting=true;flush();};
      state.abort=bridgeXHR({url:url.href,method:'GET',anonymous:true,nocache:true,responseType:'arraybuffer',timeout:900000,
        onprogress:r=>{if(r.loaded>128*1024*1024){state.abort?.abort?.();send({error:'auth.proxy.response_too_large'});}else send({type:'download-progress',loaded:r.loaded,total:r.lengthComputable?r.total:0});},
        onload:r=>{
          if(r.status<200||r.status>=300){send({error:`auth.proxy.http_error:${r.status}`,status:r.status});return;}
          const finalUrl=new URL(r.finalUrl || url.href);
          if(!['http:','https:'].includes(finalUrl.protocol)||(url.protocol==='https:'&&finalUrl.protocol!=='https:')){send({error:'auth.provider.insecure_url'});return;}
          if(!(r.response instanceof ArrayBuffer)||r.response.byteLength>128*1024*1024){send({error:'auth.proxy.response_too_large'});return;}
          bytes=new Uint8Array(r.response);send({type:'ready',url:finalUrl.href});flush();
        },
        onerror:()=>send({error:'auth.proxy.network_error'}),ontimeout:()=>send({error:'auth.proxy.timeout'})});
      return;
    }
    let url, method, headers={}, body=payload.body;
    const rpc = payload.route === 'agent-rpc';
    if(payload.route==='provider' || rpc) {
      const parsed=new URL(payload.url);
      if ((parsed.protocol!=='https:' && !(parsed.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(parsed.hostname))) || parsed.username || parsed.password || parsed.hash) throw Error('auth.provider.invalid_url');
      if(!(rpc ? ['GET','POST','DELETE'] : ['GET','POST']).includes(payload.method) || !Array.isArray(payload.headers) || typeof body!=='string') throw Error('auth.provider.invalid_request');
      const allowed=new Set(['authorization','content-type','accept','x-api-key','x-goog-api-key','anthropic-version','anthropic-dangerous-direct-browser-access']);
      const acceptsHeader = name => allowed.has(name) || (rpc && /^[a-z0-9-]+$/.test(name) && !/^(?:cookie|host|connection|content-length|origin|referer|transfer-encoding|upgrade|te|trailer|expect|keep-alive|forwarded|set-cookie|via)$|^(?:sec-|proxy-|x-forwarded-)/.test(name));
      for(const pair of payload.headers) { if(!Array.isArray(pair)||pair.length!==2||!acceptsHeader(String(pair[0]).toLowerCase())||typeof pair[1]!=='string'||/[\r\n]/.test(pair[1])) throw Error('auth.provider.invalid_header'); headers[pair[0]]=pair[1]; }
      url=parsed.href; method=payload.method;
    } else {
      if(!Object.hasOwn(routes,payload.route)) throw Error('auth.provider.unknown_route');
      [url,method]=routes[payload.route];
      if(['models','responses','chat','codex_models','codex_responses'].includes(payload.route)) {
        if(typeof payload.token!=='string'||!payload.token||/[\r\n]/.test(payload.token)) throw Error('auth.oauth.incomplete_token');
        headers.Authorization='Bearer '+payload.token;
      }
      if(payload.account_id) { if(/[\r\n]/.test(payload.account_id)) throw Error('auth.provider.invalid_account'); headers['ChatGPT-Account-Id']=payload.account_id; }
      if(['token','codex_token'].includes(payload.route)) headers['Content-Type']='application/x-www-form-urlencoded';
      if(['responses','chat','codex_responses'].includes(payload.route)) headers['Content-Type']='application/json';
    }
    const stream=rpc||['responses','chat','codex_responses'].includes(payload.route)||(payload.route==='provider'&&payload.stream===true);
    let offset=0, ready=false, finished=false, queue=[], waiting=false, failed=false;
    const flush=()=>{if(!waiting)return;if(queue.length){waiting=false;send({type:'chunk',bytes:queue.shift(),done:false});}else if(finished){waiting=false;send({type:'chunk',done:true});}};
    const chunk = response => {
      if(response.status<200||response.status>=300)return;
      if(failed)return;
      if(!ready){
        if(rpc && (!response.finalUrl || new URL(response.finalUrl).href !== url)){
          failed=true;
          send({error:'auth.proxy.guest_redirect'});
          state.abort?.abort();
          return;
        }
        const exposed = new Set(['content-type','acp-connection-id','mcp-session-id']);
        const responseHeaders = String(response.responseHeaders || '').split(/\r?\n/).flatMap(line=>{
          const colon=line.indexOf(':');
          const name=line.slice(0,colon).trim().toLowerCase();
          return colon>0 && exposed.has(name) ? [[name,line.slice(colon+1).trim()]] : [];
        });
        ready=true;
        send(rpc ? {type:'ready',url:response.finalUrl,status:response.status,headers:responseHeaders} : {type:'ready'});
      }
      const text=response.responseText || '';
      let end=text.length;
      if(end>offset && /[\uD800-\uDBFF]/.test(text[end-1])) end--;
      if(end>offset){queue.push(Array.from(new TextEncoder().encode(text.slice(offset,end))));offset=end;flush();}
    };
    state.pull=()=>{waiting=true;flush();};
    state.abort=bridgeXHR({url,method,headers,data:method==='POST'?body:undefined,anonymous:true,nocache:true,redirect:'error',
      onprogress:r=>{if(stream)chunk(r);},
      onload:r=>{if(r.status<200||r.status>=300){send({error:`auth.proxy.http_error:${r.status}`,status:r.status});return;} if(stream){chunk(r);finished=true;flush();}else {try{send({type:'result',value:JSON.parse(r.responseText)});}catch{send({error:'auth.proxy.invalid_json'});}}},
      onerror:()=>send({error:'auth.proxy.network_error'}),ontimeout:()=>send({error:'auth.proxy.timeout'}), timeout:180000});
  }
  window.addEventListener('message',event=>{
    if(event.origin!==location.origin||event.data?.type!=='wasm-agent-userscript-connect-v1'||event.ports.length!==1)return;
    const port=event.ports[0], state={closed:false}, locale=event.data.locale === 'en' ? 'en' : 'zh-Hant';
    const send=message=>{if(!state.closed)port.postMessage(message);};
    let started=false;
    port.onmessage=({data})=>{
      if(data.type==='ping')return;
      if(data.type==='cancel'){state.closed=true;state.abort?.abort();port.close();return;}
      if(data.type==='pull'){state.pull?.();return;}
      if(started){send({error:'auth.bridge.duplicate_request'});return;} started=true;
      Promise.resolve().then(async()=>{if(data.type==='probe')send({type:'result',value:{http:typeof xhrApi==='function',rpcHttp:typeof xhrApi==='function',artifact:typeof xhrApi==='function',browser:(await browser({op:'capabilities',turn:'00000000000000000000000000000000',session:'companion-probe'},()=>false)).available===true,background:'host-page',identity:companionIdentity()}});else if(data.type==='login')send({type:'result',value:await login(data.payload,send,()=>state.closed,locale)});else if(data.type==='http')openHttp(data.payload,send,state);else if(data.type==='browser')send({type:'result',value:await browser(data.payload,()=>state.closed)});else throw Error('auth.bridge.unknown_operation');}).catch(e=>send({error:e.message}));
    };
    port.start();send({type:'connected'});
  });
})();
