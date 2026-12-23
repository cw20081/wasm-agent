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
// Cross-origin artifacts should use an available companion first. Trying the
// page first generates a CORS failure even when the companion would succeed.
export async function fetchPlugin(url, {signal,onProgress} = {}) {
  const target=new URL(url,location.href);
  if(target.origin!==location.origin) await globalThis.wasmAgentAuthorizeNetwork(target.href);
  // Redirects are followed by the artifact route / fetch, so the final
  // origin is re-authorized before the bytes are used: a known origin
  // must not silently deliver a stranger origin's plugin (the retained
  // agent-network stranger confirm, applied to where it landed).
  const authorizeFinal=async response=>{
    const final=new URL(response.url||target.href);
    if(final.origin!==target.origin && final.origin!==location.origin)
      await globalThis.wasmAgentAuthorizeNetwork(final.href);
    return response;
  };
  if(target.origin!==location.origin && globalThis.wasmAgentPlan) {
    let available=globalThis.wasmAgentCompanions;
    if(!available?.extension && !available?.userscript && globalThis.wasmAgentProbeCompanions)
      available=await globalThis.wasmAgentProbeCompanions();
    signal?.throwIfAborted();
    const transports=[...(available?.extension ? ['auto'] : []),...(available?.userscript ? ['userscript'] : [])];
    if(transports.length) {
      let failure;
      const outdated=[];
      for(const transport of transports) {
        try {return await authorizeFinal(await fetchThroughCompanion(transport,target.href,signal,onProgress));}
        catch(error) {
          if(signal?.aborted) throw error;
          // A user denial (initial or redirect-final origin) aborts the
          // whole download immediately: trying the next transport would
          // re-download the artifact and re-ask the same question the
          // user just answered no to.
          if(error?.code==='NETWORK_PERMISSION_DENIED') throw error;
          if(error?.code==='auth.provider.unknown_route' || error?.code==='auth.bridge.unknown_provider_operation')
            outdated.push(transport==='auto'?'extension':'userscript');
          else failure=error;
        }
      }
      if(!failure && outdated.length) {
        const key='ui.tools.companion_artifact_update';
        const detail=outdated.join(' / ');
        const message=globalThis.wasmAgentTranslate?.(key,{companion:detail});
        throw Error(message && message!==key ? message : `Update ${detail}: installed companion does not support plugin downloads (artifact route).`);
      }
      throw failure;
    }
  }
  return authorizeFinal(await fetch(target.href,{credentials:'omit',redirect:'follow',cache:'no-store',signal}));
}

async function fetchThroughCompanion(transport, url, signal, onProgress) {
    const request = globalThis.wasmAgentPlan(transport, 'http', JSON.stringify({route:'artifact',url}),onProgress);
    const cancel = () => request.cancel?.();
    signal?.addEventListener('abort', cancel, {once:true});
    try {
      signal?.throwIfAborted();
      const stream = await request;
      if (!stream?.reader || !stream.url) throw Error('Plugin download requires an updated companion');
      const chunks = [];
      let size = 0;
      for (;;) {
        signal?.throwIfAborted();
        const {done,value} = await stream.reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxPluginBytes) throw Error('Artifact exceeds 512 MiB');
        chunks.push(value);
      }
      const response = new Response(new Blob(chunks), {status:200});
      Object.defineProperty(response, 'url', {value:stream.url});
      return response;
    } finally {
      signal?.removeEventListener('abort', cancel);
      request.cancel?.();
    }
}
