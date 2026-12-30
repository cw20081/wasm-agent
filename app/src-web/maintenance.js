// App-owned storage only. External folders, other apps and authenticator credentials are untouched.
export const appScope=()=>new URL('./',document.baseURI).href;
function workerRequest(worker,action,data){return new Promise((resolve,reject)=>{
 const {port1,port2}=new MessageChannel(),timer=setTimeout(()=>{port1.close();reject(Error('ui.maintenance.worker_timeout'));},10000);
 port1.onmessage=({data})=>{clearTimeout(timer);port1.close();data.error?reject(Error(data.error)):resolve(data.result);};
 worker.postMessage({type:'wasm-agent-maintenance',action,data},[port2]);
});}
// Pause background jobs and reject concurrent app windows for the entire snapshot/restore.
export async function withMaintenance(action,{drain=false}={}){
 if(!navigator.locks||!navigator.serviceWorker)throw Error('ui.backup.browser_unsupported');
 return navigator.locks.request('wasm-agent-backup:'+location.origin,{mode:'exclusive',ifAvailable:true},async lock=>{
  if(!lock)throw Error('ui.maintenance.other_tabs');
  const registration=await navigator.serviceWorker.getRegistration(appScope());
  const worker=registration?.active;
  if(!worker)throw Error('ui.backup.worker_required');

  const extension=globalThis.wasmAgentBackgroundExtension;
  const ext=(action,data)=>extension.request({action,data},{maintenance:true});
  const direct=(name,data)=>workerRequest(worker,name,data);
  let companion=false;
  const prepare=async send=>{
   // prepare waits for a running job for one second. Keep waiting during
   // handoff without cancelling a tool or retrying unrelated failures.
   for(;;){
    try{return await send('prepare');}
    catch(error){
     if(!drain || (error.code||error.message)!=='ui.maintenance.running')throw error;
     await new Promise(resolve=>setTimeout(resolve,250));
    }
   }
  };
  const prepareExtension=async()=>{
   if(!companion){await prepare(ext);companion=true;}
  };
  await prepare(direct);
  try{
   if(extension?.used())await prepareExtension();
   return await action(async(name,data)=>{
    if(name==='cloud-pause'){
     // A long transfer may outlive either worker's in-memory prepare flag.
     // Recheck for new tabs and running jobs before changing durable policy.
     await prepare(direct);
     if(companion)await prepare(ext);
     if(companion && data===false){
      // Companion execution may be blocked by the native-identity gate.
      // A failed companion unpause must not leave local background work
      // enabled despite a failed handoff.
      await ext(name,data);
      try{await direct(name,data);}
      catch(error){await ext(name,true).catch(()=>{});throw error;}
     }else{
      await direct(name,data);
      if(companion)await ext(name,data);
     }
     return true;
    }
    if(name==='backup-export'){
     const local=await direct(name);
     return companion?{...local,extension:await ext(name)}:local;
    }
    if(name==='backup-import'){
     if(data.extension)await prepareExtension();
     await direct(name,data);
     if(data.extension){
      try{await ext(name,data.extension);extension.mark();}
      catch(error){await direct('backup-rollback');throw error;}
     }
     return true;
    }
    if(name==='backup-rollback'&&companion)await ext(name);
    return direct(name,data);
   });
  }finally{
   await Promise.all([direct('resume'),companion?ext('resume'):null]);
  }
 });
}
export async function checkVersion(){
 const response=await fetch(new URL(`version.json?check=${Date.now()}`,appScope()),{cache:'no-store'});
 if(!response.ok)throw Error('ui.maintenance.check_failed');
 const latest=await response.json(),current=document.querySelector('meta[name="wasm-agent-version"]')?.content;
 if(typeof latest.version!=='string'||!current)throw Error('ui.maintenance.check_failed');
 const registration=await navigator.serviceWorker?.getRegistration(appScope());
 await registration?.update();
 return {current,latest:latest.version,updated:current!==latest.version};
}
async function deleteDatabase(name){return new Promise((resolve,reject)=>{
 const request=indexedDB.deleteDatabase(name);
 request.onsuccess=()=>resolve();request.onerror=()=>reject(request.error);
 request.onblocked=()=>reject(Error('ui.maintenance.other_tabs'));
});}
export async function clearApplication({reset=false,stop=async()=>{}}={}){
 const scope=appScope(),registrations='serviceWorker' in navigator?(await navigator.serviceWorker.getRegistrations()).filter(r=>r.scope===scope):[];
 // Suspend new work and refuse deletion while any background job or another app tab is active.
 const workers=registrations.map(r=>r.active).filter(Boolean);
 const extension=globalThis.wasmAgentBackgroundExtension;
 const ext=action=>extension.request({action},{maintenance:true});
 let companion=false;
 try{
  for(const worker of workers)await workerRequest(worker,'prepare');
  if(reset&&extension?.used()){await ext('prepare');companion=true;}
  await stop();
  if(companion){await ext('reset');await ext('resume');companion=false;}
  for(const registration of registrations){await registration.periodicSync?.unregister('wasm-agent-local-jobs');await registration.unregister();}
  if('caches' in globalThis)for(const name of await caches.keys()){
   if(name.startsWith('wasm-agent-shell-'+scope+'|'))await caches.delete(name);
   else if(name.startsWith('wasm-agent-shell-')&&!name.includes('|')&&await(await caches.open(name)).match(new URL('index.html',scope)))await caches.delete(name);
  }
  if(reset){
   // Vault/session storage is shared by this app on the same origin.
   const names=new Set(['wasm-agent','wasm-agent-local-background:'+scope]);
   if(indexedDB.databases)for(const {name} of await indexedDB.databases())if(['wasm-agent-local-background:','wasm-agent-local-custodian:','wasm-agent-background-proxy:'].some(prefix=>name?.startsWith(prefix)))names.add(name);
   for(const name of names)await deleteDatabase(name);
   if(navigator.storage?.getDirectory){const root=await navigator.storage.getDirectory();try{await root.removeEntry('wasm-agent',{recursive:true});}catch(error){if(error.name!=='NotFoundError')throw error;}}
   for(const storage of [localStorage,sessionStorage])for(const key of Object.keys(storage))if(/^wasm-agent(?:[/:\-]|$)/.test(key))storage.removeItem(key);
  }
  // Bypass the outgoing controller's static cache on this final navigation.
  location.replace(new URL(`?refresh=${Date.now()}`,scope));
 }catch(error){if(companion)void ext('resume').catch(()=>{});for(const worker of workers)workerRequest(worker,'resume').catch(()=>{});throw error;}
}
