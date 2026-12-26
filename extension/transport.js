import {httpError} from './errors.js';
import {guestRequest} from './guest-http.js';

const routes = {
  models: ['https://api.openai.com/v1/models', 'GET'],
  responses: ['https://api.openai.com/v1/responses', 'POST'],
  chat: ['https://api.openai.com/v1/chat/completions', 'POST'],
  token: ['https://auth.openai.com/api/accounts/oauth/token', 'POST'],
  codex_token: ['https://auth.openai.com/oauth/token', 'POST'],
  codex_models: ['https://chatgpt.com/backend-api/codex/models?client_version=0.167.1', 'GET'],
  codex_responses: ['https://chatgpt.com/backend-api/codex/responses', 'POST'],
  jwks: ['https://auth.openai.com/.well-known/jwks.json', 'GET'],
};

// Fetch hides Location on opaque redirects. Observe only this extension's own
// HTTPS registry reads. Concurrent ambiguous matches fail closed.
async function registryRead(url,options) {
  const api=globalThis.browser??globalThis.chrome;
  const event=api?.webRequest?.onHeadersReceived;
  const own=api?.runtime?.getURL?.('/');
  const locations=[];
  const capture=d=>{
    if(d.url!==url.href||d.method!==options.method||
       ![301,302,303,307,308].includes(d.statusCode)||
       ![d.initiator,d.originUrl].some(s=>s===own||s===own.slice(0,-1)))return;
    for(const h of d.responseHeaders||[])if(h.name.toLowerCase()==='location')locations.push(h.value);
  };
  if(event&&own)event.addListener(capture,{urls:['https://'+url.hostname+'/*']},['responseHeaders']);
  try {
    const response=await fetch(url.href,options);
    if(response.type!=='opaqueredirect'&&![301,302,303,307,308].includes(response.status))return response;
    await response.body?.cancel();
    // Chromium may dispatch the non-blocking webRequest event after
    // resolving fetch's opaque redirect. Wait for that event, never follow.
    if(!locations.length&&!response.headers?.has('location')&&event&&own)
      await new Promise(resolve=>setTimeout(resolve,250));
    const location=response.headers?.get('location')||(locations.length===1&&locations[0]);
    if(!location)throw Error('auth.proxy.guest_redirect');
    const dest=new URL(location,url);
    if(dest.protocol!=='https:'||dest.username||dest.password||dest.hash)throw Error('auth.proxy.guest_redirect');
    // Do not follow here. The app must obtain a separate destination grant.
    return {url:url.href,status:307,body:null,headers:new Headers({'x-agent-redirect':dest.href})};
  } finally {if(event&&own)event.removeListener(capture);}
}

// Fixed routes only. Broker owns credentials, encryption, OAuth validation and request formatting.
export async function openRequest(payload, signal) {
  if (payload?.route === 'guest-http') {
    const {url,method,headers,body} = guestRequest(payload);
    const options={method,headers,body,signal,credentials:'omit',cache:'no-store',redirect:'manual'};
    if(payload.registryRead===true&&['GET','HEAD'].includes(method)&&url.protocol==='https:')
      return registryRead(url,options);
    const response = await fetch(url.href,options);
    if (response.type === 'opaqueredirect' || [301,302,303,307,308].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      throw Error('auth.proxy.guest_redirect');
    }
    return response;
  }
  if (payload?.route === 'artifact') {
    let url;
    try { url = new URL(payload.url); } catch { throw new Error('auth.provider.invalid_url'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('auth.provider.invalid_url');
    const response = await fetch(url.href, {method:'GET', signal, credentials:'omit', cache:'no-store', redirect:'follow'});
    const finalUrl = new URL(response.url);
    if (!['http:', 'https:'].includes(finalUrl.protocol) || (url.protocol === 'https:' && finalUrl.protocol !== 'https:')) throw new Error('auth.provider.insecure_url');
    if (!response.ok) throw await httpError(response, 'provider', []);
    if (Number(response.headers.get('content-length')) > 128 * 1024 * 1024) throw new Error('auth.proxy.response_too_large');
    return response;
  }
  if (['provider','agent-rpc'].includes(payload?.route)) {
    const rpc = payload.route === 'agent-rpc';
    let url;
    try { url = new URL(payload.url); } catch { throw new Error('auth.provider.invalid_url'); }
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) || url.username || url.password || url.hash)
      throw new Error('auth.provider.insecure_url');
    if (!(rpc ? ['GET','POST','DELETE'] : ['GET','POST']).includes(payload.method) || !Array.isArray(payload.headers) || typeof payload.body !== 'string') throw new Error('auth.provider.invalid_request');
    const allowed = new Set(['authorization','content-type','accept','x-api-key','x-goog-api-key','anthropic-version','anthropic-dangerous-direct-browser-access']);
    const headers = Object.create(null);
    const acceptsHeader = name => allowed.has(name) || (rpc && /^[a-z0-9-]+$/.test(name) && !/^(?:cookie|host|connection|content-length|origin|referer|transfer-encoding|upgrade|te|trailer|expect|keep-alive|forwarded|set-cookie|via)$|^(?:sec-|proxy-|x-forwarded-)/.test(name));
    for (const pair of payload.headers) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || !acceptsHeader(pair[0].toLowerCase()) || /[\r\n]/.test(pair[1])) throw new Error('auth.provider.invalid_header');
      headers[pair[0]] = pair[1];
    }
    const response = await fetch(url.href, {method: payload.method, headers, signal, credentials:'omit', cache:'no-store', redirect:'error', ...(payload.method === 'POST' ? {body:payload.body} : {})});
    // Plugin-network broker calls opt into seeing the upstream status/body
    // (a 404 is data for them, not a provider failure). Provider calls keep
    // the structured httpError path with retry metadata.
    if (!response.ok && payload.preserve_status !== true)
      throw await httpError(response, 'provider', Object.values(headers));
    return response;
  }
  const route = payload && Object.hasOwn(routes, payload.route) ? routes[payload.route] : undefined;
  if (!route) throw new Error('auth.provider.unknown_route');
  const headers = {};
  if (['models', 'responses', 'chat', 'codex_models', 'codex_responses'].includes(payload.route)) {
    if (typeof payload.token !== 'string' || !payload.token || /[\r\n]/.test(payload.token)) throw new Error('auth.oauth.incomplete_token');
    headers.Authorization = `Bearer ${payload.token}`;
  }
  if (payload.account_id) { if (/[\r\n]/.test(payload.account_id)) throw new Error('invalid account id'); headers['ChatGPT-Account-Id'] = payload.account_id; }
  if (['token','codex_token'].includes(payload.route)) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (['responses','chat','codex_responses'].includes(payload.route)) headers['Content-Type'] = 'application/json';
  const response = await fetch(route[0], {method: route[1], headers, signal, credentials: 'omit', cache: 'no-store',
    redirect: 'error', ...(route[1] === 'POST' ? {body: payload.body} : {})});
  if (!response.ok) {
    let secrets = [payload.token];
    if (['token','codex_token'].includes(payload.route)) secrets = [...secrets, ...new URLSearchParams(payload.body).values()];
    throw await httpError(response, payload.route, secrets);
  }
  return response;
}
