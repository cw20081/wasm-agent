import {authorizePluginOrigin} from './plugin-network.js';

const maxBodyBytes = 1024 * 1024;
const maxResponseBytes = 128 * 1024 * 1024;
const maxRequests = 8;
const requestHeaders = new Set(['accept','authorization','content-type','range','if-range','if-modified-since','if-none-match','if-match','if-unmodified-since']);
const responseHeaders = new Set(['accept-ranges','content-encoding','content-length','content-range','content-type','etag','last-modified']);
const dnsEndpoint = 'https://dns.google/resolve';

function requestUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw Error('Invalid guest network URL');
  return url;
}

function requestBody(data, method) {
  if (data.bodyB64 === undefined) return undefined;
  if (method === 'GET' || method === 'HEAD' || typeof data.bodyB64 !== 'string' || data.bodyB64.length > Math.ceil(maxBodyBytes / 3) * 4)
    throw Error('Guest request body exceeds 1 MiB');
  const body = Uint8Array.from(atob(data.bodyB64), char => char.charCodeAt(0));
  if (body.byteLength > maxBodyBytes) throw Error('Guest request body exceeds 1 MiB');
  return body;
}

export function guestNetHandler(pkg, post) {
  const pending = new Map();
  let closed = false;
  // A certificate belongs to the frame that published it.
  let certificate;
  const fail = (id,error) => post({id,error:String(error?.message || error)});
  const authorize = (url,signal) => authorizePluginOrigin(pkg.id,pkg.name,url.origin,signal);

  async function extensionAvailable() {
    const available = globalThis.wasmAgentCompanions ??
      await globalThis.wasmAgentProbeCompanions?.().catch(() => null);
    return available?.extensionGuestHttp && typeof globalThis.wasmAgentPlan === 'function';
  }

  async function fetchDns(url,signal) {
    const useExtension = await extensionAvailable();
    await authorize(url,signal);
    if (!useExtension) {
      const response = await fetch(url,{credentials:'omit',redirect:'error',signal});
      if (!response.ok) throw Error('Guest DNS HTTP ' + response.status);
      return response.json();
    }
    const call = globalThis.wasmAgentPlan('auto','http',JSON.stringify({
      route:'guest-http',url:url.href,method:'GET',headers:[],
    }));
    const cancel = () => call.cancel?.();
    signal.addEventListener('abort',cancel,{once:true});
    let reader;
    try {
      const result = await call;
      reader = result.reader;
      if (!reader || result.url !== url.href || result.status !== 200)
        throw Error('Invalid guest DNS response from extension');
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

  async function download(data,request) {
    const {id} = data;
    const {signal} = request.controller;
    const url = requestUrl(data.url);
    const method = data.method ?? 'GET';
    if (typeof method !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method) || /^(CONNECT|TRACE|TRACK)$/i.test(method))
      throw Error('Unsupported guest network method');
    const body = requestBody(data,method);
    const headers = new Headers();
    for (const [name,value] of new Headers(data.headers)) {
      if ((!requestHeaders.has(name) || (name === 'authorization' && url.protocol !== 'https:'))) throw Error('Unsupported guest network header');
      headers.set(name,value);
    }
    if (body && data.contentType) headers.set('Content-Type',data.contentType);
    await authorize(url,signal);
    const useExtension = await extensionAvailable();
    // Recheck after the async probe, before issuing any network traffic.
    await authorize(url,signal);

    let reader, head, cancel;
    try {
      if (useExtension) {
        const call = globalThis.wasmAgentPlan('auto','http',JSON.stringify({route:'guest-http',url:url.href,method,headers:[...headers],bodyB64:data.bodyB64}));
        cancel = () => call.cancel?.();
        signal.addEventListener('abort',cancel,{once:true});
        const stream = await call;
        reader = stream.reader;
        if (!reader || stream.url !== url.href || !Number.isInteger(stream.status))
          throw Error('Invalid guest HTTP response from extension');
        head = {status:stream.status,via:'extension',finalUrl:stream.url,headers:stream.headers};
      } else {
        const response = await fetch(url,{method,headers,body,credentials:'omit',cache:'no-store',redirect:'error',signal});
        reader = response.body?.getReader();
        head = {status:response.status,via:'page-fetch',finalUrl:response.url || url.href,headers:[...response.headers]};
      }
      head.headers = head.headers.filter(([name]) => responseHeaders.has(name));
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
      if (cancel) {
        signal.removeEventListener('abort',cancel);
        cancel();
      }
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
