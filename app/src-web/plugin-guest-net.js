import {traceSignal,inheritTraceSignal} from './debug-log.mjs';
import {authorizePluginOrigin,isPrivateOrigin} from './plugin-network.js';
import {isProxySchemeUrl,proxyFetchWithMeta} from './proxy-scheme.js';

const maxBodyBytes = 1024 * 1024;
const maxResponseBytes = 128 * 1024 * 1024;
const maxRequests = 8;
const requestHeaders = new Set(['accept','authorization','content-type','range','if-range','if-modified-since','if-none-match','if-match','if-unmodified-since']);
const responseHeaders = new Set(['accept-ranges','content-encoding','content-length','content-range','content-type','etag','last-modified','www-authenticate','docker-content-digest','docker-distribution-api-version','retry-after']);
const dnsEndpoint = 'https://dns.google/resolve';

function requestUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw Error('Invalid guest network URL');
  return url;
}

function validateRequestBody(data, method) {
  if (data.bodyB64 === undefined) return;
  if (method === 'GET' || method === 'HEAD' || typeof data.bodyB64 !== 'string' || data.bodyB64.length > Math.ceil(maxBodyBytes / 3) * 4)
    throw Error('Guest request body exceeds 1 MiB');
  let decoded;
  try { decoded = atob(data.bodyB64); } catch { throw Error('Guest request body is not valid base64'); }
  if (decoded.length > maxBodyBytes) throw Error('Guest request body exceeds 1 MiB');
}

export function guestNetHandler(pkg, post, hostSignal) {
  const pending = new Map();
  let closed = false;
  let companionProbe;
  let companionId = 'auto';
  // A certificate belongs to the frame that published it.
  let certificate;
  const fail = (id,error) => post({id,error:String(error?.message || error)});
  // The actual method is part of the grant scope: a read approval for an
  // origin must never authorize guest writes (PUT/DELETE/…) to it.
  const authorize = (url,signal,method='GET') => {
    if(method!=='GET' && method!=='HEAD' && isPrivateOrigin(url.origin))
      throw Error(`Guest ${method} requests to loopback/private addresses are refused`);
    return authorizePluginOrigin(pkg.id,pkg.name,url.origin,signal,method);
  };

  // Guest HTTP is provided by a verified-native companion: the extension
  // when present (it refuses redirects before following them), otherwise a
  // userscript that advertises redirect-safe guest HTTP support.
  async function requireCompanion() {
    const bridge = globalThis.wasmAgentPlan;
    const unsupported = () => Error(globalThis.wasmAgentTranslate?.('auth.proxy.guest_http_unavailable')
      ?? 'Guest HTTP requires a compatible extension or userscript with redirect protection; Safari Userscripts does not support it.');
    if (typeof bridge !== 'function') throw unsupported();
    if (globalThis.wasmAgentCompanions?.extensionGuestHttp) { companionId = 'auto'; return bridge; }
    if (globalThis.wasmAgentCompanions?.userscriptGuestHttp) { companionId = 'userscript'; return bridge; }
    // The shared UI probe suppresses errors and can cache a negative result.
    // Probe directly to surface authorization and version errors.
    companionProbe ??= (async () => {
      for (const [id, kind] of [['auto','extension'], ['userscript','userscript']]) {
        try {
          const result = JSON.parse(await bridge(id,'probe','{}',undefined,undefined,traceSignal(hostSignal)));
          // Guest HTTP is sensitive: a non-native (outdated/unknown/unverified)
          // companion must not provide it, even on this direct-probe path.
          // Loopback development is the one exception, matching the shared
          // foreground probe policy (unpacked companions change independently
          // of the release manifest).
          if (result.guestHttp === true &&
              (globalThis.wasmAgentClassifyCompanion?.(kind, result) === 'native' ||
                globalThis.wasmAgentLocalDevelopment?.())) {
            companionId = id;
            return;
          }
        } catch (error) {
          if (error.code !== 'auth.bridge.unknown_provider_operation' &&
              !/not_found|timeout/.test(error.code || error.message || '')) throw error;
        }
      }
      throw unsupported();
    })().finally(() => { companionProbe = undefined; });
    await companionProbe;
    return bridge;
  }

  async function fetchDns(url,signal) {
    const bridge = await requireCompanion();
    await authorize(url,signal);
    signal.throwIfAborted();
    const call = bridge(companionId,'http',JSON.stringify({
      route:'guest-http',url:url.href,method:'GET',headers:[],
    }),undefined,undefined,traceSignal(signal));
    const cancel = () => call.cancel?.();
    signal.addEventListener('abort',cancel,{once:true});
    let reader;
    try {
      const result = await call;
      reader = result.reader;
      if (!reader || result.url !== url.href || result.status !== 200)
        throw Error('Invalid guest DNS response from companion');
      const decoder = new TextDecoder();
      let text = '', size = 0;
      for (;;) {
        signal.throwIfAborted();
        const {done,value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 65536) throw Error('Guest DNS response exceeds 64 KiB');
        text += decoder.decode(value,{stream:true});
      }
      return JSON.parse(text + decoder.decode());
    } finally {
      signal.removeEventListener('abort',cancel);
      cancel();
      await reader?.cancel?.().catch(() => {});
    }
  }

  async function lookup(id,name,signal) {
    if (typeof name !== 'string' || !/^[a-z\d_.-]{1,253}$/i.test(name))
      throw Error('Invalid guest DNS name');
    const url = new URL(dnsEndpoint);
    url.search = new URLSearchParams({name,type:'A'});
    const result = await fetchDns(url,signal);
    const answers = (result.Answer || []).filter(answer => answer.type === 1 && typeof answer.data === 'string').map(answer => answer.data);
    post({id,answers,via:url.hostname});
  }

  async function download(data,request,hops=0) {
    const {id} = data;
    const {signal} = request.controller;
    const url = isProxySchemeUrl(data.url) ? new URL(data.url) : requestUrl(data.url);
    // Normalize case before every check so 'get'/'delete' cannot slip past
    // the body, grant-scope or private-address rules keyed on the method.
    const method = typeof data.method === 'string' ? data.method.toUpperCase() : data.method ?? 'GET';
    if (typeof method !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method) || /^(CONNECT|TRACE|TRACK)$/.test(method))
      throw Error('Unsupported guest network method');
    validateRequestBody(data,method);
    // Custom scheme: the guest reaches it through the registered
    // connection-proxy plugin instead of the companion. Destination
    // authorization, redirect re-authorization and streaming backpressure
    // are the proxy layer's; the guest header allowlist still applies.
    if (isProxySchemeUrl(data.url)) {
      const headers = new Headers();
      for (const [name,value] of new Headers(data.headers)) {
        if (!requestHeaders.has(name)) throw Error('Unsupported guest network header');
        headers.set(name,value);
      }
      if (data.bodyB64 !== undefined && data.contentType) headers.set('Content-Type',data.contentType);
      const body = data.bodyB64 !== undefined
        ? Uint8Array.from(atob(data.bodyB64), c => c.charCodeAt(0)) : null;
      const {response, finalUrl} = await proxyFetchWithMeta(
        {url:data.url, method, headers:[...headers], body},
        {signal, callerPluginId:pkg.id});
      const head = {status:response.status, via:'proxy', finalUrl,
        headers:[...response.headers].filter(([name]) => responseHeaders.has(name))};
      signal.throwIfAborted();
      post({id,head});
      let size = 0;
      if (response.body) {
        const reader = response.body.getReader();
        try {
          for (;;) {
            if (data.pull) await request.take();
            signal.throwIfAborted();
            const {done,value} = await reader.read();
            signal.throwIfAborted();
            if (done) break;
            size += value.byteLength;
            if (size > maxResponseBytes) throw Error('Guest response exceeds 128 MiB');
            const chunk = value.slice().buffer;
            post({id,chunk},[chunk]);
          }
        } finally { await reader.cancel().catch(() => {}); }
      }
      post({id,done:true,...head});
      return;
    }
    const headers = new Headers();
    for (const [name,value] of new Headers(data.headers)) {
      if ((!requestHeaders.has(name) || (name === 'authorization' && url.protocol !== 'https:'))) throw Error('Unsupported guest network header');
      headers.set(name,value);
    }
    if (data.bodyB64 !== undefined && data.contentType) headers.set('Content-Type',data.contentType);
    const bridge = await requireCompanion();
    await authorize(url,signal,method);
    signal.throwIfAborted();

    const registryRead=companionId==='auto'&&url.protocol==='https:'&&['GET','HEAD'].includes(method)&&
      (hops>0||/^\/v2\/.+\/blobs\/sha256:[a-f0-9]{64}$/.test(url.pathname));
    const call = bridge(companionId,'http',JSON.stringify({route:'guest-http',url:url.href,method,headers:[...headers],bodyB64:data.bodyB64,...(registryRead?{registryRead}: {})}),undefined,undefined,traceSignal(signal));
    const cancel = () => call.cancel?.();
    signal.addEventListener('abort',cancel,{once:true});
    let reader;
    try {
      const stream = await call;
      reader = stream.reader;
      if (!reader || stream.url !== url.href || !Number.isInteger(stream.status))
        throw Error('Invalid guest HTTP response from companion');
      if(registryRead&&stream.status===307){
        const target=requestUrl(new Headers(stream.headers).get('x-agent-redirect'));
        if(hops>=4||target.protocol!=='https:'||isPrivateOrigin(target.origin))throw Error('Unsafe registry redirect');
        await reader.cancel?.();
        headers.delete('authorization');
        return download({...data,url:target.href,headers:[...headers]},request,hops+1);
      }
      const head = {status:stream.status,via:companionId === 'userscript' ? 'userscript' : 'extension',finalUrl:stream.url,
        headers:stream.headers.filter(([name]) => responseHeaders.has(name))};
      signal.throwIfAborted();
      post({id,head});
      let size = 0;
      while (reader) {
        if (data.pull) await request.take();
        signal.throwIfAborted();
        const {done,value} = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        size += value.byteLength;
        if (size > maxResponseBytes) throw Error('Guest response exceeds 128 MiB');
        const chunk = value.slice().buffer;
        post({id,chunk},[chunk]);
      }
      post({id,done:true,...head});
    } finally {
      signal.removeEventListener('abort',cancel);
      cancel();
      await reader?.cancel?.().catch(() => {});
    }
  }

  return {
    message(data) {
      const id = data?.id;
      if (closed || !Number.isSafeInteger(id)) return;
      if (data.op === 'cancel') { pending.get(id)?.controller.abort(); return; }
      if (data.op === 'pull') { pending.get(id)?.pull(); return; }
      if (pending.has(id)) return;
      if (data.op === 'ca') {
        if (certificate) post({id,pem:certificate,source:'rustls'});
        else fail(id,'No guest CA published for this frame');
        return;
      }
      if (data.op === 'ca-set') {
        const pem = data.pem;
        if (typeof pem !== 'string' || pem.length > 16384 ||
            !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END CERTIFICATE-----\s*$/.test(pem)) {
          fail(id,'Expected one guest CA certificate');
        } else {
          certificate = pem;
          post({id,ok:true,source:'rustls'});
        }
        return;
      }
      if (data.op !== 'fetch' && data.op !== 'doh') { fail(id,'Unknown guest network operation'); return; }
      if (pending.size >= maxRequests) { fail(id,'Too many guest network requests'); return; }
      const controller = new AbortController();
      inheritTraceSignal(controller.signal,hostSignal);
      let credit = false, resume;
      const request = {
        controller,
        pull() { credit = true; resume?.(); },
        async take() {
          if (!credit && !controller.signal.aborted) await new Promise(resolve => {resume = resolve;});
          resume = undefined;
          credit = false;
        },
      };
      controller.signal.addEventListener('abort',() => resume?.(),{once:true});
      pending.set(id,request);
      const timeout = setTimeout(() => controller.abort(Error('Guest network request timed out')),120000);
      const task = data.op === 'doh' ? lookup(id,data.name,controller.signal) : download(data,request);
      task.catch(error => { if (!closed) fail(id,error); }).finally(() => {
        clearTimeout(timeout);
        pending.delete(id);
      });
    },
    close() {
      closed = true;
      certificate = undefined;
      for (const {controller} of pending.values()) controller.abort();
    },
  };
}
