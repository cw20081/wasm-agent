import {traceSignal} from './debug-log.mjs';
// Keep artifact limits consistent across inspection, installation and companion downloads.
// 512 MiB: the unkernel workspace package is ~133 MiB (two distro images plus the
// kernel archives), so the old 128 MiB cap rejected it. The cap stays bounded:
// every reader enforces it incrementally while streaming, and the unpacked
// package is still confined to one workspace directory.
export const maxPluginBytes = 512 * 1024 * 1024;
// Workspace packages may carry large pinned data assets (e.g. a GGUF model
// for a local-LLM proxy plugin). Those are streamed to OPFS at install and
// hash-verified from disk, never buffered whole in memory, so the package
// bound is higher than the in-memory artifact bound above. The browser
// storage quota still fails closed below this.
export const maxWorkspaceBytes = 2 * 1024 * 1024 * 1024;
// Every request is one hop: even a previously approved origin may redirect
// to a private service. Never let any transport follow automatically.
const redirectStatuses=new Set([301,302,303,307,308]);
const redirectError=()=>Object.assign(Error(globalThis.wasmAgentTranslate?.('auth.proxy.artifact_redirect')||'Plugin download redirect blocked. Use the final URL.'),{code:'auth.proxy.artifact_redirect'});
function artifactUrl(value,base) {
  let target;
  try { target=new URL(value,base); } catch { throw Error('Invalid plugin download URL'); }
  if(!['http:','https:'].includes(target.protocol)||target.username||target.password||target.hash)
    throw Error('Invalid plugin download URL');
  if(base && new URL(base).protocol==='https:'&&target.protocol!=='https:')
    throw redirectError();
  return target;
}
export async function fetchPlugin(url, {signal,onProgress} = {}) {
  let target=artifactUrl(new URL(url,location.href).href);
  const seen=new Set();
  for (;;) {
    signal?.throwIfAborted();
    // Bound loops before any repeated request.
    if(seen.has(target.href)||seen.size>=6)throw redirectError();
    seen.add(target.href);
    if(target.origin!==location.origin) await globalThis.wasmAgentAuthorizeNetwork(target.href,'GET');
    signal?.throwIfAborted();
    const step=await fetchPluginHop(target,signal,onProgress);
    if(!step.redirect)return step.response;
    // Validate the scheme before presenting any new authorization prompt.
    target=artifactUrl(step.redirect,target.href);
  }
}

async function fetchPluginHop(target,signal,onProgress) {
  const outdated=[];
  if(target.origin!==location.origin && globalThis.wasmAgentPlan) {
    let available=globalThis.wasmAgentCompanions;
    if(!available?.extension && !available?.userscript && globalThis.wasmAgentProbeCompanions)
      available=await globalThis.wasmAgentProbeCompanions();
    signal?.throwIfAborted();
    const transports=[...(available?.extension ? ['auto'] : []),...(available?.userscript ? ['userscript'] : [])];
    if(transports.length) {
      let failure;
      for(const transport of transports) {
        try {return await fetchThroughCompanion(transport,target.href,signal,onProgress);}
        catch(error) {
          if(signal?.aborted||error?.code==='NETWORK_PERMISSION_DENIED'||
             error?.code==='auth.proxy.artifact_redirect')throw error;
          // A legacy companion does not implement artifact-v2. Do not
          // fall back to its old auto-following artifact route.
          if(['auth.provider.unknown_route','auth.bridge.unknown_provider_operation','auth.proxy.artifact_unsupported','COMPANION_NOT_NATIVE'].includes(error?.code))
            outdated.push(transport==='auto'?'extension':'userscript');
          else failure=error;
        }
      }
      if(failure)throw failure;
      // An outdated or unsupported companion may still be installed; the
      // page's own CORS-constrained manual fetch is safe (never GM XHR).
    }
  }
  let response;
  try {
    response=await fetch(target.href,{credentials:'omit',redirect:'manual',cache:'no-store',referrerPolicy:'no-referrer',signal});
  } catch(error) {
    if(signal?.aborted||!outdated.length)throw error;
    const key='ui.tools.companion_artifact_update',detail=outdated.join(' / ');
    const message=globalThis.wasmAgentTranslate?.(key,{companion:detail});
    throw Error(message && message!==key ? message : `Update/check ${detail}: safe plugin download unavailable.`);
  }
  // The page normally cannot see Location on a manual redirect. Fail
  // closed, rather than following blindly or trying a legacy companion.
  if(response.redirected || (response.url && response.url!==target.href)) {
    await response.body?.cancel();
    throw redirectError();
  }
  if(response.type==='opaqueredirect'||redirectStatuses.has(response.status)) {
    const redirect=response.headers.get('location');
    await response.body?.cancel();
    if(!redirect)throw redirectError();
    return {redirect};
  }
  return {response};
}

async function fetchThroughCompanion(transport,url,signal,onProgress) {
  // New route name is essential: older installed companions might ignore a
  // new flag on the legacy artifact route and send unauthorized requests.
  const request=globalThis.wasmAgentPlan(transport,'http',JSON.stringify({route:'artifact-v2',url}),onProgress,undefined,traceSignal(signal));
  const cancel=()=>request.cancel?.();
  signal?.addEventListener('abort',cancel,{once:true});
  try {
    signal?.throwIfAborted();
    const stream=await request;
    signal?.throwIfAborted();
    if(!stream?.reader||stream.url!==url||!Number.isInteger(stream.status))throw redirectError();
    if(redirectStatuses.has(stream.status)) {
      const redirect=new Headers(stream.headers).get('x-agent-redirect');
      if(stream.status!==307||!redirect)throw redirectError();
      return {redirect};
    }
    if(stream.status<200||stream.status>=300)throw Error(`HTTP ${stream.status}`);
    const chunks=[];
    let size=0;
    for(;;){
      signal?.throwIfAborted();
      const {done,value}=await stream.reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>maxPluginBytes)throw Error('Artifact exceeds 512 MiB');
      chunks.push(value);
    }
    const response=new Response(new Blob(chunks),{status:200});
    Object.defineProperty(response,'url',{value:stream.url});
    return {response};
  } finally {
    signal?.removeEventListener('abort',cancel);
    request.cancel?.();
  }
}
