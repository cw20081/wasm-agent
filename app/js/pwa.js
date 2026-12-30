(() => {
  if (!('serviceWorker' in navigator)) return;
  let controller = navigator.serviceWorker.controller;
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
    // The first claim only connects the page to its own worker.
    const previous = controller;
    controller = navigator.serviceWorker.controller;
    if (!previous || !controller || previous === controller) return;
    // Once mounted, even a locked UI may have input or an unlock in progress.
    const root = document.documentElement;
    if (root.dataset.ui === "html" && root.dataset.clientReady !== "true" && !document.getElementById("auth")) location.reload();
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
    if (error.code==='COMPANION_NOT_NATIVE' || error.code==='auth.bridge.unknown_provider_operation')
      throw Object.assign(Error('BG_EXTENSION_UPDATE'), {code:'BG_EXTENSION_UPDATE'});
    throw Error('BG_EXTENSION_REQUIRED');
  } finally { clearTimeout(timer); }
}

globalThis.wasmAgentBackgroundExtension = {
  used:extensionUsed,
  mark:()=>localStorage.setItem(extensionState,'1'),
  request:extensionRequest,
  syncNetworkPolicy:origins=>extensionRequest({action:'network-policy',origins}),
  syncOriginGrants:grants=>extensionRequest({action:'origin-grants',...grants}),
};

// Tier A workspace snapshot: the extension cannot see this origin's OPFS,
// so a ticket carries the files under its readPaths (bounded) and returns
// workspaceWrites, applied back to OPFS once when the result is read.
async function workspaceSnapshot(readPaths) {
  const files = [];
  let total = 0;
  const clean = path => {
    const parts = [];
    for (const part of String(path).split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..' || part.includes('\\')) return null;
      parts.push(part);
    }
    return parts.join('/');
  };
  try {
    const root = await navigator.storage.getDirectory();
    const workspace = await root.getDirectoryHandle('wasm-agent')
      .then(dir => dir.getDirectoryHandle('workspace')).catch(() => null);
    if (!workspace) return files;
    const walk = async (dir, prefix) => {
      for await (const [name, handle] of dir.entries()) {
        if (files.length >= 64 || total > 128 * 1024) return;
        const path = prefix ? prefix + '/' + name : name;
        if (handle.kind === 'directory') await walk(handle, path);
        else {
          const inside = (readPaths ?? []).some(raw => {
            const base = clean(raw);
            return base !== null && (base === '' || path === base || path.startsWith(base + '/'));
          });
          if (!inside) continue;
          const file = await handle.getFile();
          if (file.size > 64 * 1024) continue;
          const content = await file.text();
          total += content.length;
          if (total <= 128 * 1024) files.push({path, content});
        }
      }
    };
    await walk(workspace, '');
  } catch { /* snapshot is best-effort; writes still return */ }
  return files;
}

async function applyWorkspaceWrites(jobId, writes) {
  if (!Array.isArray(writes) || !writes.length) return;
  const appliedKey = 'wasm-agent/background-writes-applied';
  let applied = [];
  try { applied = JSON.parse(localStorage.getItem(appliedKey) || '[]'); } catch {}
  if (applied.includes(jobId)) return;
  const root = await navigator.storage.getDirectory();
  const app = await root.getDirectoryHandle('wasm-agent', {create: true});
  let workspace = await app.getDirectoryHandle('workspace', {create: true});
  for (const write of writes.slice(0, 64)) {
    const parts = String(write?.path ?? '').split('/')
      .filter(part => part && part !== '.');
    if (!parts.length || parts.some(part => part === '..' || part.includes('\\')) ||
        typeof write.content !== 'string' || write.content.length > 256 * 1024) continue;
    let dir = workspace;
    for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, {create: true});
    const file = await dir.getFileHandle(parts.at(-1), {create: true});
    const writer = await file.createWritable();
    await writer.write(write.content);
    await writer.close();
  }
  applied.push(jobId);
  localStorage.setItem(appliedKey, JSON.stringify(applied.slice(-200)));
}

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
  // Current domain grant lists ride along on every provision/enqueue so
  // the custodian intersection never depends on an earlier settings sync
  // having landed (revocation sync is the other path; see network-policy.js).
  const originGrants=globalThis.wasmAgentOriginGrantsSnapshot?.();
  let result;
  switch(request.action) {
    case 'origin-grants': {
      // Fan out to both custodians; surface failure so a settings
      // revocation is never silently un-recalled in the background.
      let failure=null;
      // extensionUsed is only a localStorage hint: if it was cleared
      // (or never set) while a companion is actually detected, skipping
      // the extension custodian would silently leave revoked domains
      // authorized in tier-A background tickets. Attempt the sync
      // whenever a companion is detected, mark it used on success,
      // and surface failure instead of silently not recalling.
      if (extensionUsed() || globalThis.wasmAgentCompanions?.extensionDetected)
        await sendExtension(request)
          .then(()=>localStorage.setItem(extensionState,'1'))
          .catch(error=>{failure=error;});
      await direct(request).catch(error=>{failure??=error;});
      if (failure) throw failure;
      result={ok:true};
      break;
    }
    case 'enqueue':
    case 'hold':
    case 'schedule-create': {
      // Provision the extension custodian after checking its identity and
      // background protocol. Loopback development permits unpacked builds.
      const bundle=request.provision?.credentials?.[0];
      if (bundle?.userscriptProxy) throw Error('BG_USERSCRIPT_REQUIRES_PAGE');
      const pluginSpecs=request.ticket?.scope?.plugins??[];
      const revisions=pluginSpecs.length?globalThis.wasmAgentPluginPreflight(pluginSpecs):[];
      if(revisions.some((rev,i)=>rev!==request.ticket.pluginRevisions?.[i]))
        throw Error('BG_PLUGIN_UNAVAILABLE: revision-changed');
      const create=async()=>{
        const policy=await direct({action:'policy'});
        if (!policy.enabled) throw Error('BG_DISABLED');
        if (request.schedule && (await list('schedule-list',true)).some(row=>row.scheduleId===request.schedule.id && row.state==='scheduled'))
          throw Error('BG_SCHEDULE_EXISTS');
        const {provision,...jobRequest}=request;
        if (originGrants) jobRequest.originGrants=originGrants;
        if (request.ticket?.tier !== 'A') {
          if (provision) await direct({action:'provision',...provision,originGrants});
          return direct(jobRequest);
        }
        const id=bundle.extensionId || 'auto';
        const capability=JSON.parse(await globalThis.wasmAgentPlan(id,'probe','{}'));
        if (capability.background!==3) throw Error('BG_EXTENSION_UPDATE');
        const status=globalThis.wasmAgentClassifyCompanion?.('extension',capability);
        if (status!=='native' && !globalThis.wasmAgentLocalDevelopment?.()) throw Error('BG_EXTENSION_UPDATE');
        localStorage.setItem(extensionState,'1');
        await extensionRequest({action:'policy',...policy},{id});
        // Plugin bundles follow the same companion check as credentials.
        const plugins = pluginSpecs.length
          ? await globalThis.wasmAgentBackgroundPlugins(pluginSpecs,revisions) : [];
        const provisioned = await extensionRequest({action:'provision',...provision,plugins,originGrants},{id});
        if (provisioned?.pluginStates) {
          await globalThis.wasmAgentApplyPluginStates?.(provisioned.pluginStates,provisioned.pluginStateGuards);
        }
        if (jobRequest.payload && request.ticket?.scope) {
          jobRequest.payload.files = await workspaceSnapshot(request.ticket.scope.readPaths);
          if (request.ticket.scope.browserOrigins?.length) {
            let options;
            try {options=JSON.parse(localStorage.getItem('wasm-agent-browser-controller'));} catch {}
            jobRequest.payload.browserWindow = {
              private:options?.private === true,
              foreground:options?.foreground === true,
            };
          }
        }
        return extensionRows([await extensionRequest(jobRequest,{id})])[0];
      };
      result=await navigator.locks.request('wasm-agent/background-policy:'+appScope,create);
      break;
    }
    case 'provision': {
      // Unlock-time provision: refresh custodian credentials (tier A
      // sealed, tier B memory-only) and release unlock-required jobs.
      const bundle=request.credentials?.[0];
      const provision=originGrants ? {...request,originGrants} : request;
      result=await direct(provision);
      if (bundle && extensionUsed()) {
        const id=bundle.extensionId || 'auto';
        try {
          const capability=JSON.parse(await globalThis.wasmAgentPlan(id,'probe','{}'));
          if (capability.background===3 &&
              (globalThis.wasmAgentClassifyCompanion?.('extension',capability)==='native' ||
               globalThis.wasmAgentLocalDevelopment?.())) {
            const provisioned=await extensionRequest(provision,{id});
            await globalThis.wasmAgentApplyPluginStates?.(provisioned?.pluginStates,provisioned?.pluginStateGuards);
          }
        } catch (error) {
          console.warn('[WASM Agent] Background extension provisioning failed:',error?.message);
        }
      }
      break;
    }
    case 'list':
    case 'session-jobs':
    case 'schedule-list': {
      result=await direct(request).catch(()=>[]);
      if (extensionUsed()) {
        const remote=await sendExtension(request).catch(()=>[]);
        result=[...result,...extensionRows(remote)];
      }
      break;
    }
    case 'audit-list': {
      result=await direct(request).catch(()=>[]);
      if (extensionUsed()) {
        const remote=await sendExtension(request).catch(()=>[]);
        result=[...result,...remote];
      }
      break;
    }
    case 'audit-verify': {
      result=await direct(request).catch(()=>({ok:false,entries:0}));
      if (extensionUsed()) {
        const remote=await sendExtension(request).catch(()=>null);
        if (remote) result={ok:result.ok&&remote.ok,entries:result.entries+remote.entries,
          local:result,extension:remote};
      }
      break;
    }
    case 'snooze':
    case 'acknowledge':
    case 'finish':
    case 'remove':
    case 'revoke':
      result=extensionId(request.id) ? await sendExtension({...request,id:request.id.slice(4)}) : await direct(request);
      break;
    case 'read':
      result=extensionId(request.id) ? await sendExtension({...request,id:request.id.slice(4)}) : await direct(request);
      if (result?.workspaceWrites?.length) {
        await applyWorkspaceWrites(request.id, result.workspaceWrites).catch(() => {});
      }
      if (result?.pluginStates) {
        await globalThis.wasmAgentApplyPluginStates?.(result.pluginStates,result.pluginStateGuards);
      }
      break;
    case 'schedule-remove':
      result=await navigator.locks.request('wasm-agent/background-policy:'+appScope,async()=>{
        const local=await direct(request);
        return local || (extensionUsed() && await sendExtension(request));
      });
      break;
    case 'policy': {
      const change=['enabled','notifications','locale','daytime','startHour','endHour'].some(key=>key in request);
      result=change ? await navigator.locks.request('wasm-agent/background-policy:'+appScope,async()=>{
        let failure;
        // The local PWA queue is independent of the extension. Failure
        // to communicate with the extension must not prevent local policy
        // changes (especially disabling the local queue).
        if (extensionUsed() || (request.enabled===false && globalThis.wasmAgentCompanions?.extensionDetected))
          await sendExtension(request).catch(error=>{failure=error;});
        const local=await direct(request);
        // Enabling site-background work is still permitted if the
        // companion gate rejected its own enable; the gate warns that
        // the companion needs updating. Other failures must remain visible
        // (including failure to disable an old companion).
        if (failure && !(request.enabled===true && failure.code==='BG_EXTENSION_UPDATE')) throw failure;
        return local;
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
const wakeBackground = () => {
  // Retry any grant sync that failed earlier (e.g. service worker was
  // not controlling yet); deduped in network-policy.js when unchanged.
  globalThis.wasmAgentSyncOriginGrants?.();
  globalThis.wasmAgentBackgroundRequest('{"action":"wake"}').catch(() => {});
};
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
