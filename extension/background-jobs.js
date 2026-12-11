import init, {runBackgroundLocal} from './runtime/agent_runtime.js';
import {createJobQueue} from './runtime/job-queue.js';
import {allowedAppOrigin} from './origins.js';
import {openRequest} from './transport.js';

const api = globalThis.browser ?? globalThis.chrome;
const prefix = 'wasm-agent-job:';
const scopesKey = 'backgroundJobScopes';
const queues = new Map();
let registryWrite = Promise.resolve();
let runtime;
let activeScope;
globalThis.wasmAgentAuthorizeNetwork=async value=>{
  if(!activeScope)throw Error('BG_NETWORK_AUTHORIZATION_REQUIRED');
  const url=new URL(value);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('BG_NETWORK_AUTHORIZATION_REQUIRED');
  const key='wasm-agent-network-policy:'+activeScope;
  const data=await api.storage.local.get(key);
  if(!Array.isArray(data[key])||!data[key].includes(url.origin))throw Error('BG_NETWORK_AUTHORIZATION_REQUIRED');
};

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
      database:prefix+scope,
      owners:async()=>new Set((await api.tabs.query({})).filter(tab=>tab.url?.startsWith(scope)).map(tab=>tab.id)),
      async loadRuntime() {
        runtime ??= init({module_or_path:api.runtime.getURL('runtime/agent_runtime_bg.wasm')}).catch(error=>{runtime=undefined;throw error;});
        await runtime;
        return async source=>{
          // Chrome can suspend its worker during a quiet SSE stream. Scope
          // the lifetime extension to the bounded WASM job.
          const heartbeat=setInterval(()=>void api.runtime.getPlatformInfo().catch(()=>{}),20000);
          try { return await navigator.locks.request('wasm-agent-extension-network-scope',async()=>{
            activeScope=scope;try{return await runBackgroundLocal(source);}finally{activeScope=undefined;}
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

function validateJob(job) {
  if (job.notifyOnly) return;
  const [provider,,plan] = JSON.parse(job.provider);
  if (!provider.extension_proxy || provider.userscript_proxy) throw Error('BG_INVALID');
  if (provider.kind === 'chatgptplan' && (!plan?.access || plan.path || plan.label)) throw Error('BG_LOGIN_REQUIRED');
}

export async function backgroundJob(sender,{scope,request,maintenance},reply) {
  if (!backgroundJobsAvailable()) throw Error('BG_EXTENSION_UPDATE');
  const url = new URL(scope);
  const page = new URL(sender.url);
  if (url.origin !== page.origin || !page.pathname.startsWith(url.pathname) ||
      !url.pathname.endsWith('/') || url.search || url.hash || url.username || url.password || scope !== url.href)
    throw Error('BG_INVALID');
  if(request.action==='network-policy') {
    if(!Array.isArray(request.origins)||request.origins.length>256 || !request.origins.every(value=>{try{const url=new URL(value);return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&url.origin===value;}catch{return false;}}))throw Error('BG_INVALID');
    await api.storage.local.set({['wasm-agent-network-policy:'+scope]:[...new Set(request.origins)]});reply(true);return;
  }
  await registerScope(scope);
  const queue = await queueFor(scope);
  if (maintenance) {
    if (request.action === 'backup-import') {
      for (const schedule of request.data?.schedules ?? []) validateJob(JSON.parse(schedule.job));
    }
    return queue.maintain(request,reply);
  }
  if (request.job) {
    if (!request.job.notifyOnly) {
      validateJob(request.job);
      // OPFS is isolated by origin. Extension work receives text context only.
      request.job.read_workspace = false;
    }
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
