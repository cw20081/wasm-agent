// Generic HTTP gateway for a plugin-owned embedded web view. The plugin owns
// the transport; the worker only associates the embedded client with its port.
const routes = new Map();
const clients = new Map();
const prefix = new URL('__plugin_web/', self.registration.scope).pathname;

self.addEventListener('message', event => {
  if (event.data?.type !== 'plugin-web-register' || !event.source?.id || !event.ports[0]) return;
  const {token, origin} = event.data;
  if (!/^[a-f0-9-]{36}$/.test(token || '')) return;
  let target;
  try { target = new URL(origin); } catch { return; }
  if (!['http:', 'https:'].includes(target.protocol) || target.origin !== origin) return;
  const port = event.ports[0];
  const previous = routes.get(token);
  if (previous) {
    previous.port.onmessage = null;
    previous.port.close();
    for (const finish of previous.pending.values()) finish(Error('Plugin web route replaced'));
  }
  const route = {owner:event.source.id, origin, port, pending:new Map(), cookies:new Map(), seq:0};
  routes.set(token, route);
  port.onmessage = ({data}) => {
    route.pending.get(data?.id)?.(data.error ? Error(data.error) : null, data.result);
  };
  port.start();
  port.postMessage({type:'ready'});
});

function relayHeaders(route, request, target) {
  const headers = [...request.headers].filter(([key]) =>
    !['cookie','host','origin','referer'].includes(key.toLowerCase()));
  const {protocol, pathname} = new URL(target);
  const cookies = [...route.cookies.values()]
    .filter(c => !c.secure || protocol === 'https:')
    .filter(c => pathname === c.path || pathname.startsWith(c.path.endsWith('/') ? c.path : c.path + '/'))
    .map(c => c.name + '=' + c.value);
  if (cookies.length) headers.push(['Cookie', cookies.join('; ')]);
  return headers;
}

async function postRequest(route, id, request, target) {
  const {method} = request;
  const body = ['GET','HEAD'].includes(method) ? null : await request.arrayBuffer();
  // The timeout covers body reads too. Never submit a late write.
  if (!route.pending.has(id)) return;
  const headers = relayHeaders(route, request, target);
  route.port.postMessage({type:'request', id, url:target, method, headers, body}, body ? [body] : []);
}

function relay(route, request, target) {
  return new Promise((resolve, reject) => {
    const id = ++route.seq;
    const finish = (error, result) => {
      if (!route.pending.delete(id)) return;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => finish(Error('Plugin web request timed out')), 60000);
    route.pending.set(id, finish);
    postRequest(route, id, request, target).catch(finish);
  });
}

export function pluginWebFetch(event) {
  const request=event.request, url=new URL(request.url);
  if (url.origin!==self.location.origin) return null;
  let token, path;
  if (url.pathname.startsWith(prefix)) {
    const rest=url.pathname.slice(prefix.length), slash=rest.indexOf('/');
    if(slash<0)return null;
    token=rest.slice(0,slash);path=rest.slice(slash);
  } else {
    token=clients.get(event.clientId); if(!token)return null;
    path=url.pathname;
  }
  const route=routes.get(token);
  if(!route)return Promise.resolve(new Response('Plugin web gateway unavailable. Reopen the page.',{status:503}));
  if(event.resultingClientId)clients.set(event.resultingClientId,token);
  const target=new URL(path+url.search,route.origin).href;
  return (async()=>{
    try {
      const result=await relay(route,request,target);
      for(const [name,value] of result.headers||[]) if(name.toLowerCase()==='set-cookie') {
        const parts=value.split(';').map(x=>x.trim()), first=parts.shift(), equals=first.indexOf('=');
        if(equals<=0)continue;
        const name=first.slice(0,equals), cookie={name,value:first.slice(equals+1),path:'/',secure:false};let remove=false,accept=true;
        for(const part of parts){const [key,...rest]=part.split('='),v=rest.join('=').trim();switch(key.toLowerCase()){
          case 'path': if(v.startsWith('/'))cookie.path=v;break;
          case 'secure': cookie.secure=true;break;
          case 'domain': {const host=new URL(target).hostname,domain=v.replace(/^\./,'').toLowerCase();if(host!==domain&&!host.endsWith('.'+domain))accept=false;break;}
          case 'max-age': if(Number(v)<=0)remove=true;break;
          case 'expires': if(Date.parse(v)<=Date.now())remove=true;break;
        }}
        const key=name+';'+cookie.path;if(accept){if(remove)route.cookies.delete(key);else route.cookies.set(key,cookie);}
      }
      const headers=new Headers(result.headers||[]);
      for(const key of ['content-security-policy','content-security-policy-report-only','x-frame-options','content-length','content-encoding','transfer-encoding','set-cookie'])headers.delete(key);
      const location=headers.get('location');
      if(location){const destination=new URL(location,target);if(destination.origin!==route.origin)throw Error('Cross-origin redirect requires opening the new address');headers.set('location',prefix+token+destination.pathname+destination.search+destination.hash);}
      let body=['HEAD'].includes(request.method)||[204,205,304].includes(result.status)?null:result.body;
      if(body && (headers.get('content-type')||'').toLowerCase().includes('text/html')) {
        const origin=JSON.stringify(route.origin).replace(/</g,'\\u003c');
        const root=JSON.stringify(prefix+token);
        const script=`<script>(function(){const origin=${origin},root=${root};function mapped(v){try{const u=new URL(v,origin+location.pathname.replace(root,'')+location.search);return u.origin===origin?root+u.pathname+u.search+u.hash:v}catch{return v}}const nativeFetch=window.fetch;window.fetch=function(input,options){if(input instanceof Request)return nativeFetch.call(this,new Request(mapped(input.url),input),options);return nativeFetch.call(this,mapped(input),options)};const open=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(method,url,...args){return open.call(this,method,mapped(url),...args)};const WS=function(url,protocols){let u=new URL(url,origin);if(u.host===location.host){let t=new URL(origin);u.host=t.host;u.protocol=t.protocol==='https:'?'wss:':'ws:'}return parent.__pluginWebSocket(u.href,protocols,origin)};Object.assign(WS,{CONNECTING:0,OPEN:1,CLOSING:2,CLOSED:3});window.WebSocket=WS;})();<\/script>`;
        const html=new TextDecoder().decode(body).replace(/(\b(?:src|href|action|poster)\s*=\s*[\"'])\/(?!\/)/gi, '$1'+prefix+token+'/');
        body=html.match(/<head(?:\s[^>]*)?>/i)?html.replace(/<head(?:\s[^>]*)?>/i,match=>match+script):script+html;
        headers.delete('etag');headers.set('content-type','text/html; charset=utf-8');
        headers.set('cross-origin-embedder-policy','require-corp');
        // An embedded page must not silently bypass the plugin transport.
        headers.set('content-security-policy',"default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline' blob:; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data: blob:; frame-src 'none'; form-action 'self'");
      }
      return new Response(body,{status:result.status,statusText:result.statusText?.replace(/^\d+\s*/,''),headers});
    }catch(e){return new Response('Plugin web gateway: '+String(e.message||e),{status:502,headers:{'content-type':'text/plain'}});}
  })();
}
