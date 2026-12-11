(() => {
  if (!('serviceWorker' in navigator)) return;
  let controllerUrl = navigator.serviceWorker.controller?.scriptURL;
  let updateShown = false;
  const showUpdate = () => {
    if (updateShown) return;
    updateShown = true;
    const banner = document.createElement('div');
    banner.className = 'pwa-update-notice';
    banner.setAttribute('role', 'status');
    const message = document.createElement('span');
    const button = document.createElement('button');
    button.type = 'button';
    const translate = () => { message.textContent = globalThis.wasmAgentTranslate?.('ui.update.ready') ?? 'An update is ready. Reload when you are ready.'; button.textContent = globalThis.wasmAgentTranslate?.('ui.update.reload') ?? 'Reload'; };
    translate();
    new MutationObserver(translate).observe(document.documentElement, {attributes:true, attributeFilter:['lang']});
    button.addEventListener('click', () => location.reload());
    banner.append(message, button);
    document.body.append(banner);
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const nextUrl = navigator.serviceWorker.controller?.scriptURL;
    const upgrading = !!nextUrl && (!controllerUrl || controllerUrl === nextUrl);
    controllerUrl = nextUrl;
    if (!upgrading) return;
    // Never interrupt an unlocked session, including its in-flight work or draft.
    const auth = document.getElementById('auth');
    const unlocking = document.getElementById('recovery')?.disabled;
    const beforeUi = !auth && document.documentElement.dataset.clientReady !== 'true';
    if (document.documentElement.dataset.ui === 'html' && (beforeUi || (auth && !auth.hidden && !unlocking))) location.reload();
    else showUpdate();
  });
  const register = async () => {
    try {
      const registration = await navigator.serviceWorker.register('service-worker.js', {updateViaCache:'none'});
      const update = () => registration.update().catch(() => {});
      update();
      window.addEventListener('online', update);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') update();
      });
    } catch (error) {
      console.warn('Service Worker registration failed', error);
    }
  };
  window.addEventListener('load', register, {once:true});
})();

async function backgroundRequest(request) {
  const endpoint = navigator.serviceWorker?.controller;
  if (!endpoint) throw Error('BG_UNAVAILABLE');
  return new Promise((resolve, reject) => {
    const {port1,port2} = new MessageChannel();
    const finish = (error,result) => {
      clearTimeout(timer);
      port1.close();
      if (error) reject(Error(error));
      else resolve(JSON.stringify(result));
    };
    const timer = setTimeout(() => finish('BG_TIMEOUT'),7000);
    port1.onmessage = ({data}) => finish(data.error,data.result);
    endpoint.postMessage({...request,type:'wasm-agent-background'},[port2]);
  });
}


const appScope = new URL('./',document.baseURI).href;
const extensionState = 'wasm-agent/background-extension:' + appScope;
const extensionUsed = () => localStorage.getItem(extensionState) === '1';
const extensionId = id => id?.startsWith('ext:');
const extensionRows = rows => rows.map(row=>({...row,id:'ext:'+row.id}));

async function extensionRequest(request,{id='auto',maintenance=false}={}) {
  const call=globalThis.wasmAgentPlan;
  if (!call) throw Error('BG_EXTENSION_REQUIRED');
  const pending=call(id,'background-job',JSON.stringify({scope:appScope,request,maintenance}));
  const timer=setTimeout(()=>pending.cancel?.(),9000);
  try { return JSON.parse(await pending); }
  catch(error) {
    if (/^BG_|^ui\./.test(error.code || error.message)) throw error;
    if (error.code==='auth.bridge.unknown_provider_operation') throw Error('BG_EXTENSION_UPDATE');
    throw Error('BG_EXTENSION_REQUIRED');
  } finally { clearTimeout(timer); }
}

globalThis.wasmAgentBackgroundExtension = {
  used:extensionUsed,
  mark:()=>localStorage.setItem(extensionState,'1'),
  request:extensionRequest,
  syncNetworkPolicy:origins=>extensionRequest({action:'network-policy',origins}),
};

globalThis.wasmAgentBackgroundRequest = async source => {
  const request=JSON.parse(source);
  const direct=async command=>JSON.parse(await backgroundRequest(command));
  const sendExtension=command=>extensionRequest(command);
  const list=async (name,required=false) => {
    const [local,remote]=await Promise.all([
      direct({action:name}),
      extensionUsed() ? sendExtension({action:name}).catch(error=>{if(required)throw error;return [];}) : [],
    ]);
    return [...local,...extensionRows(remote)].sort((a,b)=>b.created-a.created);
  };
  let result;
  switch(request.action) {
    case 'enqueue':
    case 'hold':
    case 'schedule-create': {
      // Ticket + custodian provision. The credential bundle is sensitive:
      // it is provisioned to the extension only when the companion is
      // verified native (extensionStatus contract); otherwise the job
      // falls back to the PWA tier as unlock-required with no snapshot.
      const bundle=request.provision?.credentials?.[0];
      if (bundle?.userscriptProxy) throw Error('BG_USERSCRIPT_REQUIRES_PAGE');
      const create=async()=>{
        const policy=await direct({action:'policy'});
        if (!policy.enabled) throw Error('BG_DISABLED');
        if (request.schedule && (await list('schedule-list',true)).some(row=>row.scheduleId===request.schedule.id && row.state==='scheduled'))
          throw Error('BG_SCHEDULE_EXISTS');
        const {provision,...jobRequest}=request;
        if (!bundle?.extensionProxy) {
          if (provision) await direct({action:'provision',...provision});
          return direct(jobRequest);
        }
        const id=bundle.extensionId || 'auto';
        const capability=JSON.parse(await globalThis.wasmAgentPlan(id,'probe','{}'));
        if (capability.background!==3) throw Error('BG_EXTENSION_UPDATE');
        const status=capability.extensionStatus ?? globalThis.wasmAgentExtensionStatus ??
          (capability.identity?.integrity===true ? 'native' : 'unverified');
        if (status!=='native' && bundle.secret) {
          // Do not hand credentials to an unverified companion.
          await direct({action:'provision',macKey:provision.macKey,revokeEpoch:provision.revokeEpoch,credentials:[]});
          return direct(jobRequest);
        }
        localStorage.setItem(extensionState,'1');
        await extensionRequest({action:'policy',...policy},{id});
        await extensionRequest({action:'provision',...provision},{id});
        return extensionRows([await extensionRequest(jobRequest,{id})])[0];
      };
      result=await navigator.locks.request('wasm-agent/background-policy:'+appScope,create);
      break;
    }
    case 'provision': {
      // Unlock-time provision: refresh custodian credentials (tier A
      // sealed, tier B memory-only) and release unlock-required jobs.
      const bundle=request.credentials?.[0];
      if (bundle?.extensionProxy && extensionUsed()) {
        const capability=JSON.parse(await globalThis.wasmAgentPlan(bundle.extensionId||'auto','probe','{}')).catch?.(()=>null) ?? null;
        const status=capability?.extensionStatus ?? globalThis.wasmAgentExtensionStatus ??
          (capability?.identity?.integrity===true ? 'native' : 'unverified');
        if (status==='native' || !bundle.secret) {
          result=await sendExtension(request).catch(()=>null);
          break;
        }
      }
      result=await direct(request);
      break;
    }
    case 'list':
    case 'session-jobs':
    case 'schedule-list':
    case 'audit-list': {
      result=await direct(request).catch(()=>[]);
      if (extensionUsed()) {
        const remote=await sendExtension(request).catch(()=>[]);
        result=[...result,...remote];
      }
      break;
    }
    case 'audit-verify':
      result=await direct(request).catch(()=>({ok:false,entries:0}));
      break;
    case 'finish':
    case 'remove':
    case 'read':
    case 'revoke':
      result=extensionId(request.id) ? await sendExtension({...request,id:request.id.slice(4)}) : await direct(request);
      break;
    case 'schedule-remove':
      result=await navigator.locks.request('wasm-agent/background-policy:'+appScope,async()=>{
        const local=await direct(request);
        return local || (extensionUsed() && await sendExtension(request));
      });
      break;
    case 'policy': {
      const change=['enabled','notifications','locale'].some(key=>key in request);
      result=change ? await navigator.locks.request('wasm-agent/background-policy:'+appScope,async()=>{
        if (extensionUsed()) await sendExtension(request);
        return direct(request);
      }) : await direct(request);
      break;
    }
    case 'invalidate-snapshots': {
      // Legacy name: tickets are not deleted on provider change; the
      // credential epoch mismatch surfaces at run time. Fan out the note.
      if (extensionUsed()) await sendExtension(request).catch(() => {});
      result = await direct(request).catch(() => 0);
      break;
    }
    case 'wake':
      if (extensionUsed()) void sendExtension(request).catch(()=>{});
      result=await direct(request);
      break;
    default:
      result=await direct(request);
  }
  return JSON.stringify(result);
};
const wakeBackground = () => globalThis.wasmAgentBackgroundRequest('{"action":"wake"}').catch(() => {});
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('controllerchange',wakeBackground);
  window.addEventListener('online',wakeBackground);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wakeBackground();
  });
  window.addEventListener('load',wakeBackground,{once:true});
  setInterval(() => {
    if (document.visibilityState === 'visible') wakeBackground();
  },30000);
}

if ('serviceWorker' in navigator) {
  window.addEventListener('pagehide', event => {
    if (!event.persisted) {
      navigator.serviceWorker.controller?.postMessage({type:'wasm-agent-background',action:'page-exit'});
    }
  });
}
