import init, {runBackgroundLocal} from '../runtime/agent_runtime.js';
import {createJobQueue} from './job-queue.js';
import '../oauth-identity.js';
// Per-job network authorization: the queue host checks the ticket's
// origins. The global grant list is only an upper bound at ticket issue
// time and no longer authorizes background traffic by itself.
globalThis.wasmAgentAuthorizeNetwork=async()=>{throw Error('BG_NETWORK_AUTHORIZATION_REQUIRED');};
function installHostGlobals(host){
  globalThis.wasmAgentAuthorizeNetwork=async value=>{
    const target=new URL(value,self.registration.scope);
    if(target.origin===new URL(self.registration.scope).origin)return host.checkAlive();
    return host.authorizeNetwork(target.href);
  };
  globalThis.wasmAgentBackgroundHost=async(action,source)=>{
    const params=JSON.parse(source);
    const handlers={
      waitRevoked:()=>host.waitRevoked(),
      subticket:p=>host.createSubticket(p),
      browser:p=>host.browser(p),
      audit:p=>host.audit(p.type,p.detail),
    };
    if(!handlers[action])throw Error('BG_NEEDS_ATTENTION');
    return JSON.stringify(await handlers[action](params)??null);
  };
}
function clearHostGlobals(){
  globalThis.wasmAgentAuthorizeNetwork=async()=>{throw Error('BG_NETWORK_AUTHORIZATION_REQUIRED');};
  delete globalThis.wasmAgentBackgroundHost;
}

const SYNC = 'wasm-agent-local-jobs';
const scope = self.registration.scope;
const appUrl = path => new URL(path,scope);
let wakeTimer;

globalThis.wasmAgentPlanLock = () => new Promise((resolve,reject)=>{
  if (!navigator.locks) return reject(Error('BG_UNAVAILABLE'));
  navigator.locks.request('wasm-agent/chatgpt-plan', () => new Promise(release=>resolve(release))).catch(reject);
});

function validateDirectRequest(message) {
  // Tier B/C: tickets only, no provider snapshot in the payload. Secret
  // credentials arrive via memory-only provision, never in a job row.
  if (message.payload?.provider !== undefined) throw Error('BG_PROVIDER_SNAPSHOT_FORBIDDEN');
  for (const bundle of message.credentials ?? []) {
    if (bundle.userscriptProxy) throw Error('BG_USERSCRIPT_REQUIRES_PAGE');
  }
}

export function installBackground(cacheName) {
  const queue = createJobQueue({
    tier:'B',
    database:'wasm-agent-local-background:' + scope,
    custodianDatabase:'wasm-agent-local-custodian:' + scope,
    owners:async () => new Set((await self.clients.matchAll({includeUncontrolled:true,type:'window'})).map(client=>client.id)),
    async loadRuntime() {
      const cache = await caches.open(cacheName);
      const response = await cache.match(appUrl('runtime/agent_runtime_bg.wasm'));
      if (!response) throw Error('BG_MISSING_RUNTIME');
      await init({module_or_path:response});
      return async (source,host)=>{
        installHostGlobals(host);
        try { return await runBackgroundLocal(source); }
        finally { clearHostGlobals(); }
      };
    },
    async onNotify(job,state,policy,message) {
      if (self.Notification?.permission !== 'granted') return false;
      const locale = policy.locale === 'zh-Hant' ? 'zh-Hant' : 'en';
      const response = await (await caches.open(cacheName)).match(appUrl(`runtime/locales/${locale}.json`));
      const strings = response ? await response.json() : {};
      await self.registration.showNotification('WASM Agent', {
        body:typeof message === 'string' && message ? message.slice(0,200) :
          strings[state === 'completed' ? 'ui.background.notification_completed' : 'ui.background.notification_failed'] || state,
        tag:'wasm-agent-job-'+job.id,
        data:{jobId:job.id},
        icon:appUrl('pwa/icon-192.png').href,
      });
    },
    async onEnqueue() {
      await self.registration.periodicSync?.register(SYNC,{minInterval:15*60*1000}).catch(() => {});
    },
    async onDue(due) {
      clearTimeout(wakeTimer);
      if (due == null) return;
      const wait = due - Date.now();
      if (wait <= 0) {
        if (navigator.onLine !== false) await self.registration.sync?.register(SYNC).catch(() => {});
      } else if (wait <= 60000) {
        wakeTimer = setTimeout(() => queue.wake().catch(() => {}),wait);
      }
    },
  });

  self.addEventListener('notificationclick',event=>{
    if (!event.notification.tag.startsWith('wasm-agent-job-')) return;
    event.notification.close();
    event.waitUntil((async()=>{
      const windows=await self.clients.matchAll({type:'window'});
      const page=windows.find(client=>client.url.startsWith(scope) && !client.url.includes('/pwa/'));
      const id = event.notification.data?.jobId || event.notification.tag.slice('wasm-agent-job-'.length);
      if (page) {
        await page.focus();
        page.postMessage({type:'wasm-agent-job-open',id});
      } else {
        await self.clients.openWindow(appUrl('#background='+encodeURIComponent(id)).href);
      }
    })());
  });
  for (const name of ['sync','periodicsync']) self.addEventListener(name,event=>{
    if (event.tag === SYNC) event.waitUntil(queue.wake());
  });
  self.addEventListener('message',event=>{
    const message=event.data;
    if (!event.source?.url.startsWith(scope) ||
        !['wasm-agent-background','wasm-agent-maintenance'].includes(message?.type)) return;
    if (message.type === 'wasm-agent-background' && message.action === 'page-exit') {
      self.registration.sync?.register(SYNC).catch(() => {});
      event.waitUntil(new Promise(resolve=>setTimeout(resolve,750)).then(queue.wake));
      return;
    }
    const port=event.ports[0];
    if (!port) return;
    event.waitUntil((async()=>{
      const reply=result=>port.postMessage({result});
      try {
        if (message.type === 'wasm-agent-maintenance') {
          if (message.action === 'prepare') {
            const others=(await self.clients.matchAll({type:'window',includeUncontrolled:true})).filter(client=>
              client.id!==event.source.id && client.url.startsWith(scope) && !new URL(client.url).pathname.endsWith('/editor.html'));
            if (others.length) throw Error('ui.maintenance.other_tabs');
          }
          await queue.maintain(message,reply);
        } else {
          validateDirectRequest(message);
          await queue.handle(message,event.source.id,reply);
        }
      } catch(error) {
        port.postMessage({error:/^(BG_[A-Z_]+|ui\.[a-z_.]+)$/.test(error?.message) ? error.message : 'BG_STORAGE'});
      } finally { port.close(); }
    })());
  });
}
