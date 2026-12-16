import init, {runBackgroundLocal} from './runtime/agent_runtime.js';
import {createJobQueue} from './runtime/job-queue.js';
import {allowedAppOrigin, DEFAULT_APP_ORIGINS} from './origins.js';
import {openRequest} from './transport.js';
import {custodianBrowserCall, custodianJavascriptCall, installHostGlobals, clearHostGlobals} from './custodian.js';
import {custodianPluginCall} from './plugin-host.js';

const api = globalThis.browser ?? globalThis.chrome;
const prefix = 'wasm-agent-job:';
const scopesKey = 'backgroundJobScopes';
const queues = new Map();
let registryWrite = Promise.resolve();
let runtime;
export const backgroundJobsAvailable = () => !!api.alarms && !!api.runtime.getManifest().content_security_policy?.extension_pages;

function registerScope(scope) {
  const update = registryWrite.then(async () => {
    const {[scopesKey]:scopes=[]} = await api.storage.local.get(scopesKey);
    if (scopes.includes(scope)) return;
    if (scopes.length >= 64) throw Error('BG_QUEUE_FULL');
    await api.storage.local.set({[scopesKey]:[...scopes,scope]});
  });
  registryWrite = update.catch(()=>{});
  return update;
}

globalThis.wasmAgentPlanLock = () => new Promise((resolve,reject)=>{
  if (!navigator.locks) return reject(Error('BG_UNAVAILABLE'));
  navigator.locks.request('wasm-agent/chatgpt-plan', () => new Promise(release=>resolve(release))).catch(reject);
});
globalThis.wasmAgentPlan = (_id,operation,source) => {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const result = (async()=>{
    if (operation !== 'http') throw Error('BG_LOGIN_REQUIRED');
    const payload = JSON.parse(source);
    const headersDeadline = setTimeout(cancel,27000);
    const response = await openRequest(payload,abort.signal).finally(()=>clearTimeout(headersDeadline));
    if (['responses','chat','codex_responses'].includes(payload.route) || (payload.route === 'provider' && payload.stream))
      return {reader:response.body.getReader(),cancel};
    return JSON.stringify(await response.json());
  })();
  result.cancel = cancel;
  return result;
};

async function queueFor(scope) {
  if (!queues.has(scope)) {
    queues.set(scope,createJobQueue({
      tier:'A',
      database:prefix+scope,
      custodianDatabase:prefix+'custodian:'+scope,
      async browserCall(request) {
        if (request.op==='end') return custodianBrowserCall(request);
        const {appOrigins=[]}=await api.storage.local.get('appOrigins');
        const reserved=new Set([...DEFAULT_APP_ORIGINS,...appOrigins,new URL(scope).origin]);
        const allowedOrigins=(request.allowedOrigins ?? []).filter(origin=>!reserved.has(origin));
        const revokedOrigins=(request.revokedOrigins ?? []).filter(origin=>!reserved.has(origin));
        return custodianBrowserCall({...request,allowedOrigins,revokedOrigins});
      },
      pluginCall:custodianPluginCall,
      javascriptCall:custodianJavascriptCall,
      owners:async()=>new Set((await api.tabs.query({})).filter(tab=>tab.url?.startsWith(scope)).map(tab=>tab.id)),
      async loadRuntime() {
        runtime ??= init({module_or_path:api.runtime.getURL('runtime/agent_runtime_bg.wasm')}).catch(error=>{runtime=undefined;throw error;});
        await runtime;
        return async (source,host)=>{
          // Chrome can suspend its worker during a quiet SSE stream. Scope
          // the lifetime extension to the bounded WASM job.
          const heartbeat=setInterval(()=>void api.runtime.getPlatformInfo().catch(()=>{}),20000);
          try { return await navigator.locks.request('wasm-agent-extension-network-scope',async()=>{
            installHostGlobals(host);
            try{return await runBackgroundLocal(source);}finally{clearHostGlobals();}
          }); }
          finally { clearInterval(heartbeat); }
        };
      },
      async onEnqueue() {
        if (!await api.alarms.get(prefix+scope))
          await api.alarms.create(prefix+scope,{periodInMinutes:0.5});
      },
      async onDue(due) {
        if (due == null) await api.alarms.clear(prefix+scope);
        else await api.alarms.create(prefix+scope,{when:Math.max(Date.now()+30000,due),periodInMinutes:0.5});
      },
      async onNotify(job,state,policy,message) {
        const locale=policy.locale === 'zh-Hant' ? 'zh-Hant' : 'en';
        const strings=await fetch(api.runtime.getURL(`runtime/locales/${locale}.json`)).then(r=>r.json());
        const id=prefix+job.id;
        await api.storage.session.set({[id]:scope});
        await api.notifications.create(id,{
          type:'basic',title:'WASM Agent',message:typeof message === 'string' && message ? message.slice(0,200) :
            strings[state === 'completed' ? 'ui.background.notification_completed' : 'ui.background.notification_failed'],
          iconUrl:api.runtime.getURL('runtime/icon-192.png'),
        });
      },
    }));
  }
  return queues.get(scope);
}

function validateTicketRequest(request) {
  // Custodian-side shape check; MAC/scope verification happens in the queue.
  if (request.ticket && (request.ticket.v !== 2 || typeof request.ticket.mac !== 'string')) {
    throw Error('BG_TICKET_INVALID');
  }
  for (const bundle of request.credentials ?? []) {
    if (!bundle?.providerRef?.profileId || typeof bundle.provider !== 'string' ||
        bundle.userscriptProxy) throw Error('BG_INVALID');
  }
  for (const bundle of request.plugins ?? []) {
    if (!/^[a-z][a-z0-9_]{0,23}$/.test(bundle?.id ?? '') ||
        !/^[a-f0-9]{64}$/.test(bundle?.sha256 ?? '')) throw Error('BG_INVALID');
    if (bundle.kind === 'view') {
      if (typeof bundle.pkgJson !== 'string' ||
          bundle.pkgJson.length > 34 * 1024 * 1024) throw Error('BG_INVALID');
    } else if (typeof bundle?.bytesB64 !== 'string' ||
        bundle.bytesB64.length > 12 * 1024 * 1024) throw Error('BG_INVALID');
  }
}

export async function backgroundJob(sender,{scope,request,maintenance},reply) {
  if (!backgroundJobsAvailable()) throw Error('BG_EXTENSION_UPDATE');
  const url = new URL(scope);
  const page = new URL(sender.url);
  if (url.origin !== page.origin || !page.pathname.startsWith(url.pathname) ||
      !url.pathname.endsWith('/') || url.search || url.hash || url.username || url.password || scope !== url.href)
    throw Error('BG_INVALID');
  if(request.action==='network-policy') {
    // Legacy global grant list sync from older app builds: accept and
    // ignore so they do not break. Current builds sync both grant lists
    // via action 'origin-grants' into the custodian (sealed), and the
    // queue intersects ticket scope with them at execution time, so
    // revoking a domain recalls already-issued background tickets.
    reply(true);return;
  }
  await registerScope(scope);
  const queue = await queueFor(scope);
  if (maintenance) {
    return queue.maintain(request,reply);
  }
  validateTicketRequest(request);
  if (request.payload) {
    // OPFS is isolated by origin: extension work receives a file snapshot
    // in the ticket payload and returns workspaceWrites, never live OPFS.
    request.payload.readWorkspace = false;
  }
  if (request.action === 'release') throw Error('BG_INVALID');
  return queue.handle(request,sender.tab.id,reply);
}

async function forScopes(action) {
  if (!backgroundJobsAvailable()) return;
  const {[scopesKey]:scopes=[],appOrigins=[]} = await api.storage.local.get([scopesKey,'appOrigins']);
  await Promise.allSettled(scopes.filter(scope=>allowedAppOrigin(new URL(scope).origin,appOrigins))
    .map(async scope=>action(await queueFor(scope),scope)));
}

api.alarms?.onAlarm.addListener(event=>{
  if (event.name.startsWith(prefix))
    void forScopes((queue,scope)=>event.name===prefix+scope ? queue.wake() : undefined);
});
api.tabs.onRemoved.addListener(tabId=>{
  void forScopes(queue=>queue.handle({action:'release'},tabId,()=>{}));
});
api.tabs.onUpdated.addListener((tabId,change,tab)=>{
  if (change.status === 'loading' || change.url) {
    void forScopes((queue,scope)=>{
      if (change.status === 'loading' || !tab.url?.startsWith(scope)) {
        return queue.handle({action:'release'},tabId,()=>{});
      }
    });
  }
});
api.runtime.onStartup.addListener(()=>{void forScopes(queue=>queue.wake());});
api.runtime.onInstalled?.addListener(({previousVersion})=>{
  if (previousVersion === '0.6.1') {
    void api.alarms.clear('wasm-agent-background-proxy').catch(()=>{});
    indexedDB.deleteDatabase('wasm-agent-background-pairs-v1');
  }
});

api.notifications?.onClicked.addListener(id=>{
  if (!id.startsWith(prefix)) return;
  void (async()=>{
    const {[id]:scope}=await api.storage.session.get(id);
    if (!scope) return;
    const existing=(await api.tabs.query({})).find(tab=>tab.url?.startsWith(scope));
    const url=new URL(existing?.url || scope);
    url.hash='background='+encodeURIComponent('ext:'+id.slice(prefix.length));
    if (existing) {
      await api.tabs.update(existing.id,{active:true,url:url.href});
      await api.windows.update(existing.windowId,{focused:true});
    } else await api.tabs.create({url:url.href});
    await api.notifications.clear(id);
  })().catch(()=>{});
});
api.notifications?.onClosed.addListener(id=>{
  if (id.startsWith(prefix)) void api.storage.session.remove(id).catch(()=>{});
});
